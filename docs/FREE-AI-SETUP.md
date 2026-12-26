# KhmerVoicePro: bộ điều phối AI miễn phí (Preview)

## Phạm vi

- Groq Whisper vẫn là nguồn STT hiện có; Whisper chạy trực tiếp trên trình duyệt chưa tích hợp trong đợt này. FFmpeg/WebCodecs vẫn xuất video trên trình duyệt.
- Azure Translator F0 dịch dự phòng **sau khi đã có transcript**; kết quả giữ nguyên số câu, thứ tự, người nói và timestamps. Đây là dịch máy, không có khả năng phân vai/biên tập khẩu ngữ giống Gemini. Khi thiếu hồ sơ nhân vật dùng giọng mặc định; kiểm tra chất lượng trước khi xuất.
- Azure Speech F0 hỗ trợ giọng Khmer `km-KH-SreymomNeural` nữ và `km-KH-PisethNeural` nam. Dùng giọng có sẵn, không nhân bản giọng. Có thể ưu tiên Azure hoặc để dự phòng khi Gemini quá tải/429. Giới hạn 600 ký tự/giữ mỗi lần gọi để không vượt kích thước phản hồi Vercel.
- Gemini Auto nhận diện danh sách model trên key đang chọn; ưu tiên Flash-Lite cho dịch text và không gửi yêu cầu tới cặp key/model đã biết đang bị khóa quota. Danh sách model không chứng minh quota.
- Với project Gemini đăng ký bên dưới, **mọi key thuộc project dùng chung một ngân sách**, không đổi project để vượt hạn mức. Số lượt còn lại là **ước tính ngân sách ứng dụng**, không phải quota trực tiếp từ Google. Lượt gọi bên ngoài web và TPM có thể khiến Google từ chối sớm hơn. API Gemini không báo số RPD thực tế qua API key.

Chỉ dùng API và nội dung được phép. Không truyền dữ liệu nhạy cảm qua Gemini Free; xem [điều khoản Google](https://ai.google.dev/gemini-api/terms). Không có dịch vụ cloud miễn phí không giới hạn hoặc cam kết SLA. Các provider được bật riêng và không tự tạo tài nguyên trả phí.

## 1. Supabase (ưu tiên môi trường staging)

Chạy hai file SQL trong SQL Editor **sau khi kiểm tra đúng project**, không reset dữ liệu:

- [20261226_free_ai_budget.sql](../migrations/20261226_free_ai_budget.sql)
- [20261226_gemini_project_budgets.sql](../migrations/20261226_gemini_project_budgets.sql)

Hai migration tạo thêm bảng riêng và RPC giới hạn quyền `service_role`. Không chỉnh bảng auth/user/plan hiện tại. Các bộ đếm dùng khóa giao dịch Postgres, dùng chung giữa các nhân viên và server instances. Nếu RPC thất bại thì không gọi API Azure hoặc Gemini project đã đăng ký. Chưa có migration trên database thật: cần chạy và kiểm thử trên staging trước khi phát hành. Không dùng dữ liệu production nhạy cảm để thử.

## 2. Azure (chỉ tạo đúng pricing tier F0)

Tạo hai resource trên [Azure Portal](https://portal.azure.com/): Translator F0, Speech F0 có hỗ trợ Khmer. Không chọn Standard/S0 hoặc tài nguyên trả phí. Xác nhận danh sách gói, hạn mức và điều kiện dùng thương mại trước khi bật.

Thêm biến **server-only** vào Vercel Project Settings → Environment Variables → chọn Preview, nhánh `fix/api-stability`:

```text
AZURE_FREE_F0_CONFIRMED=1
AZURE_TRANSLATOR_KEY=<key của tài nguyên Translator F0>
AZURE_TRANSLATOR_REGION=<region của Translator>
AZURE_SPEECH_KEY=<key của tài nguyên Speech F0>
AZURE_SPEECH_REGION=<region của Speech>
AZURE_FREE_TTS_FIRST=1
```

Đặt `AZURE_FREE_TTS_FIRST=0` nếu muốn Gemini là ưu tiên cho TTS. Nếu chưa có cả hai resource, có thể bật riêng từng nguồn. Đừng dán key vào GitHub, chat hoặc biến `VITE_*`. Giữ `SUPABASE_SERVICE_ROLE_KEY` và URL Supabase đã cấu hình trong môi trường server. Phải Redeploy Preview để nhận biến mới. Trong kho API key, người dùng Pro/Agency hoặc Admin cần đồng ý cho phép gửi nội dung sang Azure. Không thay đổi quyền dùng thử Free hiện tại.

Ngân sách an toàn của web: Translator 1.900.000 ký tự/tháng, 20.000/user/ngày, 15 request/60 giây; Speech 475.000 ký tự/tháng, 5.000/user/ngày, 18 request/60 giây. Tính lượt đặt trước kể cả khi phản hồi không chắc chắn, để tránh vượt ngân sách. Ngân sách tháng UTC, dùng tài nguyên F0 chuyên dụng cho app để số liệu không bị sai do ứng dụng khác. Đây là giới hạn của **web**, không thay thế quota của Azure. Nguồn: [Translator F0](https://azure.microsoft.com/en-us/pricing/details/translator/), [Speech F0](https://azure.microsoft.com/en-us/pricing/details/speech/).

## 3. Gemini tự lựa chọn model và theo dõi ngân sách project

Trong Google AI Studio → [Rate Limits](https://aistudio.google.com/rate-limit), lấy Project ID và RPD/RPM còn được cấp cho từng model. Không suy ra quota bằng số lượng key. Chỉ đăng ký project hợp lệ mà bạn có quyền sử dụng. Mọi key của cùng project phải map về cùng project.

Trong web Preview → Kho API Key → chọn key hiện tại → "Sao chép mã nhận diện key" (SHA-256; không phải API key gốc). Lặp cho các key thuộc **cùng project**, dùng hash để đăng ký.

Biến server-only:

```text
GEMINI_FREE_QUOTA_CONFIRMED=1
GEMINI_FREE_QUOTA_PROJECTS_JSON=[{"projectId":"PROJECT-ID-THAT","keySha256":["<64-hex-sha256-key>"],"models":[{"model":"gemini-3.5-flash-lite","rpd":500,"rpm":15},{"model":"gemini-3.1-flash-lite","rpd":500,"rpm":15},{"model":"gemini-3.8-flash-tts","rpd":10,"rpm":3}]}]
```

**Các số chỉ là ví dụ**, lấy đúng số từ project bạn đang cấu hình. Nếu web bắt đầu theo dõi giữa ngày, có thể khai báo `"baselineDate":"YYYY-MM-DD","baselineUsed":2` theo ngày Pacific cho từng model để tính cả các lượt đã dùng trước khi kích hoạt. Khi sang ngày mới, baseline cũ hết hiệu lực. Không nhập baseline hai lần cho những lượt web đã đếm.

Khi bật ngân sách dùng chung, một key chưa map không được gọi Gemini cho tài khoản được quản lý. Web dùng một lần tra fingerprint để tìm các key sẵn sàng thuộc **cùng project đã chọn**, ưu tiên model tương thích có ngân sách còn lại và giữ chỗ bằng ngân sách chung trước mỗi lần gọi. Không tự đổi sang project khác khi gặp hạn mức hoặc bị tạm ngưng. Khi Google trả quota cấp project/khu vực bằng 0, web dừng ngay và cách ly các key đã xác định cùng project trong trình duyệt; không tự thử lại vào ngày hôm sau. Chỉ đặt lại trạng thái sau khi xác nhận Google đã khôi phục quyền; trạng thái cách ly ở trình duyệt không phải khóa trung tâm của mọi thiết bị. Nếu quản trị viên biết project bị tạm ngưng, loại bỏ project khỏi JSON hoặc đặt các model của nó về 0, rồi redeploy. Model không đăng ký không được gọi. Google 429 vẫn được tôn trọng dù bộ đếm app cho rằng còn lượt. Không bật billing trả phí chỉ để test.

## 4. Kiểm thử trước khi hợp nhất

1. Áp hai SQL trên staging và đảm bảo chỉ service role có thể gọi RPC.
2. Redeploy Preview với các biến riêng. Không dán secret trong ảnh/log.
3. Mở web thử, xem trạng thái nguồn trong Kho API Key; bật consent Azure nếu dùng.
4. Chọn một key hợp lệ đã map, chọn Auto, thử một video ngắn có lời thoại thật. Xác minh tuyến Groq/Gemini/Azure và chất lượng dịch/giọng.
5. Thử nhiều nhân viên đồng thời trên staging; kiểm tra shared RPM/RPD, provider 429, quota tháng/ngày, và batch còn giữ file khi tạm dừng. Chỉ kiểm thử trong ngân sách thực, không spam API.
6. So sánh video đầu ra, timestamps, số câu, âm lượng và chất lượng Khmer. Kiểm tra cả clip có hai người và đoạn dài.
7. Không hợp nhất main cho tới khi admin xác nhận kết quả test, hoàn tất migration và điều khoản dữ liệu.

Các test tự động chỉ mô phỏng phản hồi Azure/Supabase và logic nội bộ. Chưa chứng minh quota thực hay chất lượng âm thanh thật.

## 5. Điều phối nhiều nhân viên (bật riêng sau migration và kiểm thử)
- Apply `migrations/20261226_gemini_operational_controls.sql` to the same Supabase project. New health and job-slot tables are protected by RLS; only service_role can use their RPCs. Existing quotas and account data are not reset.
- Set `GEMINI_OPS_CONFIRMED=1` in the **Preview branch only** after the migration succeeds. Default caps are two active Batch videos per verified project, one active job per employee/project; 50 analysis and 100 TTS reserved calls per employee/project per Pacific day. Variables `GEMINI_OPS_MAX_ACTIVE_JOBS`, `GEMINI_OPS_USER_ANALYSIS_RPD` and `GEMINI_OPS_USER_TTS_RPD` can lower/adjust caps within the provider-approved quota; they do not grant additional quota.
- The optional shared health flag can be set only by an authenticated administrator (including when their real Gemini request reports project-wide zero quota). Other users can't globally block a project based on untrusted client text; locally observed failures stop their own queue. Restore only after confirming provider access is restored.
- Before starting a Batch video, the app checks estimated remaining RPM/RPD for both analysis and TTS, shared health and per-user caps. Shared admission tickets have a FIFO slot check, bounded waiting, 5-minute leases renewed during processing, and cleanup on release/expiry. The media stays in the employee's browser, not in Supabase. Jobs not admitted remain queued locally; reopening the tab does not restore an unuploaded file.
- For each started video, the same atomic reservation still applies to every provider request. Existing analysis and TTS IndexedDB caches are reused; speculative next-video generation was removed. Daily reservation counts are available without hitting Gemini, and batch results include approximate calls used/saved per file. These numbers include app-side attempts only; they aren't exact Google TPM or actual billable token counts. Provider RPM/TPM errors and policy restrictions remain authoritative.
- Test a registered permitted project on Preview, test two concurrent users and the block/unblock behavior, then consider enabling Production with appropriate approved project registrations. Never move a blocked project into production or enable billing implicitly.
