# KẾ HOẠCH TRIỂN KHAI TRỌN GÓI: HỆ THỐNG LUYỆN THI TOÁN – AI CHẤM BÀI (KIẾN TRÚC SONG TRỤ & TIỆN ÍCH CHẤM CHUẨN)

> **Hướng dẫn dành cho AI Coding Agent (Google AI Studio):**
> Hãy đọc toàn bộ bản đặc tả này và thực hiện nâng cấp đồng bộ toàn bộ mã nguồn hiện có của dự án. Không xóa các tính năng đang hoạt động tốt (soạn đề Word/OMML, hiển thị LaTeX, camera chụp bài, bảng điểm), chỉ tái cấu trúc luồng dữ liệu, tối ưu tốc độ, bổ sung dự phòng 4 tầng và nâng cấp Chrome Extension theo đúng thiết kế dưới đây.

## 1. MỤC TIÊU CỐT LÕI & NGUYÊN TẮC PHÂN VAI DỮ LIỆU

1. **Firestore — Nguồn đọc/ghi ưu tiên số 1 cho tốc độ siêu nhanh (< 300ms):**

   * Lưu **toàn bộ dữ liệu nhẹ**: đề thi, danh sách lớp, học sinh, cấu hình mở đề, đáp án/biểu điểm, bài nộp (metadata + đáp án trắc nghiệm), điểm AI chấm, nhận xét, trạng thái xác nhận của giáo viên và sổ điểm.

   * Tuyệt đối **KHÔNG** gọi Google Apps Script trước khi đọc Firestore trong luồng vào thi (`getPublicStatusFirestore`).

   * Giảm 90–95% lượt đọc Firestore bằng kỹ thuật gộp tài liệu (`publicCatalog/v1`, `studentsByClass/{className}`) kết hợp cache `localStorage` theo `catalogVersion`.

2. **Google Drive — Chỉ lưu ảnh/tệp bài làm học sinh & kho dự phòng khẩn cấp:**

   * **Chỉ lưu ảnh bài làm học sinh** (và tệp đính kèm nếu có) lên Google Drive để tiết kiệm dung lượng và tránh ghi thừa.

   * **CẤM TUYỆT ĐỐI** việc lưu ảnh base64 vào Firestore (xóa bỏ cơ chế ghi `submissions/{id}/pendingImages` vào Firestore).

   * Hỗ trợ **Gom lô (Batch Upload 3–4 ảnh/lần gọi)** trực tiếp từ trình duyệt lên Apps Script để tránh nghẽn đồng thời khi 40 học sinh × 8 ảnh nộp cùng một lúc.

3. **PDF chấm bài — Tạo & lưu hoàn toàn trong Bộ nhớ tạm (RAM / IndexedDB Cache):**

   * Khi giáo viên chấm bài, hệ thống tải ảnh từ Drive về trình duyệt, ghép PDF trọn bộ (Đề + Đáp án + Bảng 16 câu TN + Ảnh tự luận) và **lưu vào bộ nhớ tạm (Blob RAM / IndexedDB tạm thời, tự dọn sau khi chấm xong)** — **KHÔNG tải ngược PDF lên Google Drive**.

   * Đẩy thẳng PDF từ bộ nhớ tạm + **Skill chấm Toán** sang Gemini qua Chrome Extension $\rightarrow$ nhận điểm & nhận xét về Firestore ở trạng thái **`ai_graded_pending_review` (Chờ giáo viên xác nhận)** $\rightarrow$ Giáo viên duyệt/chỉnh sửa rồi bấm **"Xác nhận & Công bố điểm"**.

4. **Đảm bảo 100% học sinh luôn nộp được bài (Dự phòng 4 tầng):**

   * Vượt giới hạn `4.5 MB` của Vercel Serverless bằng cách tải ảnh trực tiếp từ trình duyệt lên Google Apps Script.

   * Khi Firestore lỗi/hết quota $\rightarrow$ tự động chuyển mạch lưu bài vào Drive + Google Sheets "Hộp đen".

   * Khi Drive lỗi/nghẽn $\rightarrow$ chốt phiếu bài & điểm trắc nghiệm lên Firestore + giữ ảnh trong Outbox IndexedDB tự đẩy ngầm.

   * Khi rớt mạng hoàn toàn $\rightarrow$ xuất **Gói nộp khẩn cấp Offline (`.zip`)** để gửi giáo viên nhập vào hệ thống.

5. **Tách sạch dấu vết môn Ngữ văn cũ:**

   * Đổi tên IndexedDB từ `nguvan7_student_store` sang `toan_thcs_store` (vẫn hỗ trợ đọc/di chuyển bản nháp cũ nếu có).

   * Chuẩn hóa mã câu hỏi trong `src/types.ts` phù hợp cấu trúc đề Toán (16 câu Trắc nghiệm + các câu Tự luận).

## 2. THIẾT KẾ CƠ SỞ DỮ LIỆU FIRESTORE (TỐI ƯU QUOTA & TỐC ĐỘ)

### 2.1. Các Collection chính

1. `settings/meta` (1 document siêu nhẹ):

   ```
   {
     "catalogVersion": 12,
     "isActive": true,
     "activeExamIds": ["exam_01"],
     "updatedAt": "2026-..."
   }
   
   ```

2. `publicCatalog/v1` (1 document duy nhất chứa toàn bộ danh mục công khai):

   ```
   {
     "catalogVersion": 12,
     "classes": ["9A1", "9A2"],
     "exams": [
       {
         "id": "exam_01",
         "title": "Đề thi thử Toán 9 - Số 01",
         "durationMinutes": 90,
         "isActive": true,
         "mcqCount": 16,
         "essayCount": 4,
         "updatedAt": "..."
       }
     ]
   }
   
   ```

   * *Chiến lược đọc phía Học sinh:* Đọc `localStorage` trước để hiển thị ngay lập tức (0ms). Đồng thời đọc 1 document `settings/meta`. Chỉ khi `meta.catalogVersion !== local.catalogVersion` mới đọc `publicCatalog/v1` và cập nhật `localStorage`.

3. `studentsByClass/{className}` (1 document cho mỗi lớp thay vì 40 document rời):

   ```
   {
     "className": "9A1",
     "catalogVersion": 12,
     "students": [
       { "id": "st_01", "orderIndex": 1, "fullName": "Nguyễn Văn A" }
     ]
   }
   
   ```

4. `exams/{examId}`: Nội dung chi tiết đề thi (chỉ tải khi học sinh bấm "Bắt đầu làm bài", và cache theo `examId + updatedAt`).

5. `examRubrics/{examId}`: Đáp án 16 câu trắc nghiệm + biểu điểm tự luận + **Skill chấm Toán riêng của đề** (nếu có). **Bắt buộc bảo vệ trong `firestore.rules`**: chỉ tài khoản Giáo viên đã xác thực mới được đọc/ghi.

6. `submissions/{submissionId}` (Giữ nhẹ `< 5 KB`):

   ```
   {
     "id": "sub_xxx",
     "clientSubmissionKey": "uuid-v4-chong-nop-trung",
     "examId": "exam_01",
     "className": "9A1",
     "studentId": "st_01",
     "studentName": "Nguyễn Văn A",
     "orderIndex": 1,
     "submittedAt": "2026-...",
     "mcqAnswers": { "1": "A", "2": "C" },
     "mcqScore": 3.5,
     "mcqDetail": { "correct": 14, "total": 16 },
     "aiEssayScore": 4.75,
     "aiTotalScore": 8.25,
     "finalEssayScore": null,
     "finalTotalScore": null,
     "status": "submitted | pending_media_sync | ai_graded_pending_review | confirmed_published",
     "storageProvider": "gdrive",
     "driveFolderId": "drive_folder_id",
     "driveFiles": [
       { "fileId": "xxx", "name": "trang_01.jpg", "mimeType": "image/jpeg", "pageOrder": 1 }
     ],
     "aiFeedback": {
       "essayItems": [],
       "overallComment": "...",
       "confidence": "high",
       "needsTeacherReview": false,
       "reviewReason": ""
     },
     "teacherConfirmedAt": null,
     "teacherConfirmedBy": null
   }
   
   ```

   * *Lưu ý hiển thị phía Học sinh:* Học sinh chỉ thấy điểm cuối cùng (`finalTotalScore`) và nhận xét khi `status === "confirmed_published"`. Khi bài đang ở `ai_graded_pending_review`, học sinh chỉ thấy trạng thái *"Đã nộp — Giáo viên đang kiểm duyệt điểm"*.

## 3. KIẾN TRÚC LƯU TRỮ GOOGLE DRIVE & GOOGLE SHEETS "HỘP ĐEN"

### 3.1. Cây thư mục gọn nhẹ trên Google Drive

```
LuyenThiToan_BaiLam/
├── 01_BaiLam_HocSinh/
│   └── {Lop}/
│       └── {MaDe}/
│           └── {STT}_{TenKhongDau}_{SubId}/
│               ├── trang_01.jpg ... trang_08.jpg
│               └── submission_meta.json
├── 02_DuPhong_HeThong/
│   ├── catalog_snapshot.json
│   └── pending_firestore_sync/
│       └── {SubId}.json
└── 03_SoDiem_DuPhong (Google Sheet - tự động ghi log mỗi lần nộp/xác nhận điểm)

```

*(Không lưu PDF chấm bài lên Drive để tiết kiệm dung lượng và tăng tốc độ chấm).*

### 3.2. Đặc tả API Google Apps Script v3 (Hỗ trợ Gom Lô Batch Upload)

Cập nhật `src/lib/googleDriveStorage.ts` hỗ trợ cấu hình **2 URL Apps Script** (`primaryScriptUrl` và `backupScriptUrl` tùy chọn). Mọi request gửi từ trình duyệt dùng `POST` với `Content-Type: text/plain;charset=utf-8` (body là JSON string) để **tránh CORS preflight** và **bỏ qua giới hạn 4.5 MB của Vercel**.

Các `action` chuẩn của Apps Script v3:

* `health_check`: Trả về `{ ok: true, latencyMs, driveQuotaOk: true }`.

* `upload_student_batch` (**QUAN TRỌNG CHO 40 HS × 8 ẢNH**): Nhận `{ folderPath, files: [{ fileName, mimeType, base64Data, pageOrder }] }` (mỗi lô 3–4 ảnh, tổng \~0.8–1.2 MB) $\rightarrow$ Tạo thư mục 1 lần duy nhất, lưu toàn bộ ảnh trong lô, trả về `{ ok: true, folderId, uploaded: [{ fileId, name, pageOrder }] }`.

  * *Lợi ích:* 8 ảnh chỉ tốn **2 lần gọi Apps Script** thay vì 8 lần, giảm 75% tải đồng thời khi cả lớp 40 em nộp bài cùng lúc!

* `save_submission_meta`: Lưu `submission_meta.json` vào thư mục bài làm; nếu `firestoreFailed === true`, lưu thêm bản sao vào `02_DuPhong_HeThong/pending_firestore_sync/{subId}.json` và ghi 1 dòng vào Google Sheet `03_SoDiem_DuPhong`.

* `list_pending_firestore_sync` / `mark_synced_firestore`: Đồng bộ bài dự phòng từ Drive về Firestore.

* `save_catalog_snapshot` / `get_catalog_snapshot`: Ghi/đọc bản sao danh mục đề & lớp dự phòng.

## 4. CƠ CHẾ NỘP BÀI DỰ PHÒNG 4 TẦNG (PHÍA HỌC SINH)

Cập nhật `src/lib/draftDb.ts` và `src/components/student/ExamWorkspace.tsx`:

1. **Tầng 1 — Tự động lưu nháp & Khóa mã phiên (`toan_thcs_store`):**

   * Lưu nháp vào IndexedDB mỗi 2 giây (đáp án trắc nghiệm, danh sách ảnh, thời gian còn lại, `clientSubmissionKey`).

   * Dùng **Screen Wake Lock API** giữ màn hình điện thoại không tắt khi đang tải ảnh.

   * Khóa nút "Nộp bài" chống bấm đúp; hiển thị thanh tiến trình rõ ràng (*Nén 8 ảnh* $\rightarrow$ *Đang gửi lô 1/2* $\rightarrow$ *Đang gửi lô 2/2* $\rightarrow$ *Chốt phiếu điểm* $\rightarrow$ *Hoàn tất*).

2. **Tầng 2 — Nén ảnh thông minh & Gom lô chống nghẽn đồng thời:**

   * Nén ảnh trên trình duyệt: cạnh dài tối đa `1600px`, JPEG quality `0.80` (\~180–250 KB/ảnh, rõ nét chữ viết tay và công thức Toán).

   * Chia thành từng lô **4 ảnh/lô** (8 ảnh = 2 lô), gửi tuần tự từng lô kèm độ trễ ngẫu nhiên (jitter `300–1200ms`) để dàn tải khi 40 em bấm nộp cùng giây.

   * Tự thử lại tối đa 3 lần (backoff `1.5s -> 4s -> 8s`); nếu `primaryScriptUrl` bận sẽ tự xoay sang `backupScriptUrl` (nếu có).

3. **Tầng 3 — Chuyển mạch tự động khi 1 trong 2 kho lỗi:**

   * *Nếu Firestore lỗi / hết quota:* Đẩy ảnh + `submission_meta.json` lên Drive (`firestoreFailed: true`) + ghi Sheet Hộp đen. Hiện biên nhận thành công cho học sinh.

   * *Nếu Drive lỗi / quá tải:* Ghi ngay phiếu bài + đáp án trắc nghiệm lên Firestore với `status: 'pending_media_sync'` (chốt giờ nộp hợp lệ). Lưu ảnh vào bảng `outbox_uploads` trong IndexedDB để tự động đẩy ngầm lên Drive khi hết nghẽn.

4. **Tầng 4 — Gói nộp bài khẩn cấp Offline (`.zip`):**

   * Khi mạng rớt hoàn toàn lúc hết giờ, hiển thị nút **"Tải gói nộp bài khẩn cấp (.zip)"** đóng gói `meta.json` (có dấu thời gian + SHA-256 checksum) + toàn bộ ảnh để gửi Zalo cho giáo viên.

## 5. NÂNG CẤP CỔNG GIÁO VIÊN & QUY TRÌNH CHẤM PDF TẠM $\rightarrow$ CHỜ XÁC NHẬN

Cập nhật `src/components/teacher/TeacherPortal.tsx`, `TeacherSubmissionReviewModal.tsx` và `src/lib/geminiManualBridge.ts`:

1. **Luồng tạo PDF trong Bộ nhớ tạm (Temp Memory / IndexedDB Cache):**

   * Khi giáo viên bấm chấm 1 bài (hoặc chấm hàng loạt theo hàng đợi), `geminiManualBridge.ts` tải 8 ảnh từ Drive về trình duyệt, tự động xoay thẳng ảnh ngang, đánh số trang (`Trang 1/8`), ghép cùng Đề + Đáp án + Bảng điểm 16 câu Trắc nghiệm thành `Blob` PDF trong RAM (và cache tạm trong IndexedDB `temp_grading_pdfs` tối đa 5 bài gần nhất, tự xóa sau khi chấm xong để không tốn bộ nhớ máy).

   * Tuyệt đối **không upload PDF lên Drive**.

2. **Quy trình Chấm AI $\rightarrow$ Chờ Giáo Viên Xác Nhận:**

   * Gửi PDF tạm + **Skill chấm Toán** sang Gemini qua Chrome Extension.

   * Khi nhận kết quả JSON từ Gemini, hệ thống lưu vào Firestore với trạng thái **`ai_graded_pending_review`** (`aiEssayScore`, `aiTotalScore`, `aiFeedback`).

   * Trên Cổng Giáo viên hiển thị rõ thẻ lọc **"Chờ xác nhận (N bài)"** kèm cờ vàng cho những bài `needsTeacherReview: true` (ảnh mờ, AI phân vân, hoặc lệch phép cộng).

   * Giáo viên mở bài đối chiếu nhanh ảnh gốc + điểm AI đề xuất $\rightarrow$ chỉnh sửa nếu cần $\rightarrow$ bấm **"Xác nhận & Công bố điểm"** (hoặc nút **"Xác nhận hàng loạt"** cho các bài có độ tin cậy cao `confidence: "high"`). Lúc này hệ thống mới ghi `finalTotalScore` và chuyển trạng thái sang `confirmed_published`.

3. **Thanh Sức Khỏe Hệ Thống & Trung Tâm Đồng Bộ (Sync Center):**

   * Đèn trạng thái **Firestore** & **Google Drive**, nút **"Đồng bộ bài từ Drive về Firestore"**, nút **"Xuất bản lại danh mục nhanh"** và nút **"Nhập gói bài nộp Offline (.zip)"**.

## 6. NÂNG CẤP TIỆN ÍCH MỞ RỘNG CHROME (`public/chrome-extension/`) KÈM SKILL CHẤM TOÁN

Cập nhật đồng bộ `manifest.json`, `background.js`, `app_bridge.js`, `gemini_automator.js`:

1. **Gửi trọn gói PDF tạm + Skill chấm Toán:**

   * `app_bridge.js` nhận `{ submissionId, studentName, examTitle, mcqScore, mcqSummary, gradingPdfBase64, gradingSkillPrompt }` từ Cổng Giáo viên (truyền trực tiếp từ bộ nhớ tạm, không qua server).

   * `background.js` quản lý hàng đợi chấm lần lượt từng bài trên 1 tab Gemini duy nhất, tự giải phóng bộ nhớ `gradingPdfBase64` ngay sau khi đính kèm xong để trình duyệt luôn mượt.

2. **Chuẩn hóa Skill chấm Toán & Khóa cấu trúc `<GRADING_JSON>`:**

   * Skill chấm Toán đính kèm yêu cầu Gemini chấm chi tiết từng bước giải Tự luận theo biểu điểm, chỉ rõ bước đúng/sai bằng ký hiệu LaTeX, và trả về duy nhất 1 khối JSON trong cặp thẻ `<GRADING_JSON>...</GRADING_JSON>`:

     ```
     {
       "submissionId": "sub_xxx",
       "mcqScore": 3.5,
       "essayItems": [
         {
           "question": "Câu 17",
           "maxScore": 1.5,
           "score": 1.25,
           "comment": "Biến đổi đúng bước 1, sai dấu ở bước rút gọn cuối ($x^2 - 4$)."
         }
       ],
       "essayScore": 4.75,
       "totalScore": 8.25,
       "overallComment": "Nhận xét tổng quát ngắn gọn, khích lệ...",
       "confidence": "high | medium | low",
       "needsTeacherReview": false,
       "reviewReason": ""
     }
     
     ```

   * **Tự kiểm tra Toán học & Bảo vệ LaTeX trong `gemini_automator.js`:**

     * Tự cộng lại `computedEssay = sum(essayItems.score)`, làm tròn chuẩn `0.25`, kiểm tra `totalScore === mcqScore + computedEssay` ($\le 10.0$). Nếu AI cộng sai, Extension tự hiệu chỉnh và bật `needsTeacherReview: true`.

     * Escape chuẩn ký tự `\\` trong JSON để không hỏng công thức LaTeX (`$\frac{a}{b}$`, `$\sqrt{x}$`, `$\Delta$`).

     * Đa bộ chọn DOM dự phòng + chờ văn bản ổn định `2.5s` mới trích xuất; nếu lỗi vẫn có nút **"Sao chép JSON thủ công"**.

## 7. DANH SÁCH TỆP CẦN CẬP NHẬT & KỊCH BẢN KIỂM THỬ

1. `firestore.rules` & `src/types.ts` (thêm trạng thái `ai_graded_pending_review`, `confirmed_published`).

2. `src/lib/draftDb.ts` (đổi sang `toan_thcs_store`, thêm `outbox_uploads` và `temp_grading_pdfs`).

3. `src/lib/googleDriveStorage.ts` (hỗ trợ `upload_student_batch` 4 ảnh/lô, 2 URL Apps Script, jitter + retry).

4. `src/lib/firestoreStore.ts` (Firestore ưu tiên số 1, `publicCatalog/v1`, xóa `pendingImages`, thêm hàm xác nhận điểm & đồng bộ Drive).

5. `src/components/student/ExamWorkspace.tsx` & `StudentHome.tsx` (luồng nộp 4 tầng, gom lô 4 ảnh, Wake Lock, gói `.zip` offline).

6. `src/lib/geminiManualBridge.ts`, `TeacherSubmissionReviewModal.tsx`, `TeacherPortal.tsx` (PDF lưu bộ nhớ tạm, luồng Chờ giáo viên xác nhận, Sync Center).

7. `public/chrome-extension/*` (nhận PDF tạm + Skill chấm Toán, giải phóng RAM sau khi gửi, khóa `<GRADING_JSON>`).