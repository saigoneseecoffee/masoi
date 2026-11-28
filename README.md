# Ma Sói Saigonesee

App chia bài Ma Sói cho điện thoại: quản trò tạo phòng với mã PIN, người chơi nhập PIN + tên, quản trò bấm **Chia bài**, mỗi điện thoại nhận vai của mình. Quản trò thấy ai cầm vai gì, có checklist đêm/ngày, đánh dấu người bị loại, ghi chú trạng thái từng vai.

- `index.html`: toàn bộ trang web (GitHub Pages).
- `apps-script/Code.gs`: máy chủ Google Apps Script, ghi dữ liệu vào Google Sheet "Ma Sói Saigonesee – Dữ liệu phòng chơi".

## Thử ngay không cần máy chủ

Mở `index.html?mock=1`. Dữ liệu giả lưu trong trình duyệt; mở thêm tab để giả nhiều người chơi.

## Cài máy chủ (làm một lần)

1. Mở Google Sheet **Ma Sói Saigonesee – Dữ liệu phòng chơi** → **Tiện ích mở rộng → Apps Script**.
2. Xóa code mẫu, dán toàn bộ `apps-script/Code.gs`, bấm Lưu.
3. **Triển khai → Tùy chọn triển khai mới → Ứng dụng web**:
   - Thực thi dưới dạng: **Tôi**
   - Ai có quyền truy cập: **Bất kỳ ai**
4. Cấp quyền khi Google hỏi, rồi sao chép **URL ứng dụng web** (kết thúc bằng `/exec`).
5. Dán URL đó vào `CONFIG.API_URL` ở đầu phần `<script>` trong `index.html`.

Khi sửa `Code.gs` sau này: **Triển khai → Quản lý triển khai → sửa → Phiên bản mới** để giữ nguyên URL.

## Bảo mật

- Sheet giữ riêng tư; trang web chỉ nói chuyện với Apps Script.
- Mỗi điện thoại có một mã bí mật; Apps Script chỉ trả về vai của chính máy đó.
- Chỉ máy tạo phòng (hoặc mở link quản trò) mới xem được toàn bộ vai.
- Phòng không hoạt động 12 giờ thì PIN được dùng lại.
