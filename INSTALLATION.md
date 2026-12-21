# 📦 Cài đặt & Cập nhật

Hướng dẫn cài đặt, bootstrap và cập nhật **C4F OpenCode Config** cùng repo skill [c4f-agent-skills](https://github.com/MaiTheHao/c4f-agent-skills). Quay lại [README.md](README.md).

## ✅ Yêu cầu

- `git` trên `PATH` — script dừng ngay nếu thiếu.
- `python3` để chạy `c4f_update.py`.
- Node.js/`npm` khi cần cài dependencies (`npm install`).
- OpenCode 2.x cho cấu hình này.

## 🖥️ Đường dẫn mục tiêu

| Repo | Vai trò | Linux/macOS | Windows |
|---|---|---|---|
| `c4f-opencode-config` | `main` | `~/.config/opencode` | `%USERPROFILE%\.config\opencode` (dự phòng `%APPDATA%\opencode`) |
| `c4f-agent-skills` | `skills` | `~/.agents/skills` | `%USERPROFILE%\.agents\skills` |

Cả hai repo dùng nhánh `master`.

## 🛠️ Cài thủ công

```bash
git clone https://github.com/MaiTheHao/c4f-opencode-config.git ~/.config/opencode
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
```

Lệnh `install` thiết lập lần đầu và dùng để cập nhật về sau; có thể chạy lại an toàn. Lệnh sẽ cài cả skill quy trình từ [c4f-agent-skills](https://github.com/MaiTheHao/c4f-agent-skills) vào `~/.agents/skills`.

> [!NOTE]
> Trên Windows, chạy cùng các lệnh này trong PowerShell với đường dẫn `$HOME\.config\opencode\skills\c4f-update\scripts\c4f_update.py`. Không có wrapper PowerShell riêng.

### `install` làm gì?

| Bước | Hành vi |
|---|---|
| Đường dẫn thiếu hoặc trống | `git clone` (tạo cả thư mục cha) |
| Đường dẫn là git repo | `git pull --ff-only` khi cây sạch và đang trễ; nếu không, báo trạng thái và giữ nguyên cây làm việc |
| Đường dẫn không phải git repo và không trống | **Từ chối**; không di chuyển, đổi tên hay xoá gì, chỉ in bước xử lý thủ công |
| Dependencies | Chạy `npm install` khi có `package.json` và `node_modules` bị thiếu hoặc `package.json`/`package-lock.json` đã thay đổi kể từ lần cài trước; `--no-deps` bỏ qua |
| Cấu hình | Tạo `opencode.jsonc` (`$schema`, `experimental.subagent_depth: 2`) **chỉ khi chưa tồn tại**; không bao giờ ghi đè file đã có; `--no-config` bỏ qua |
| Cache cảnh báo | Xoá mục của các repo vừa được clone/pull khỏi cache cập nhật để lần mở OpenCode sau không báo chúng đang trễ |

Hai repo được xử lý độc lập: `main` bị chặn không làm dừng việc cài `skills`.

Lần chạy `install` đầu tiên có thể mất vài phút do `npm install`. Nếu bị timeout, chạy lại `install` — script bỏ qua những phần đã hoàn tất.

## 🤖 Cài bằng AI agent

Dán prompt này vào AI agent có quyền chạy lệnh terminal:

```text
Cài đặt C4F OpenCode Config cho máy này.

1. Nếu ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py chưa tồn tại, clone repo:
   git clone https://github.com/MaiTheHao/c4f-opencode-config.git ~/.config/opencode
2. Chạy:
   python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
3. Đọc kết quả và báo rõ trạng thái của từng repo. Chỉ báo cài thành công nếu lệnh trả exit code 0. Nếu có lỗi hoặc trạng thái cần xử lý thủ công, nêu đúng nguyên nhân và bước tiếp theo; không tự ý reset, clean, stash hoặc ghi đè dữ liệu cục bộ.
```

## 🔄 Cập nhật

```bash
# Kiểm tra trạng thái, không thay đổi gì
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py status

# Đồng bộ cấu hình, skill và dependencies
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
```

Chỉ cập nhật một repo bằng `install --only main` hoặc `install --only skills`. Script chỉ fast-forward; nếu có thay đổi cục bộ hoặc nhánh bị lệch, xem [hướng dẫn xử lý thủ công](skills/c4f-update/references/manual-update.md).

### Cờ và mã thoát

| Lệnh | Cờ | Ý nghĩa |
|---|---|---|
| `status` | `--json` | Xuất trạng thái dạng JSON |
| `status` | `--no-fetch` | Bỏ qua `git fetch` (dùng khi offline) |
| `install` | `--only both\|main\|skills` | Giới hạn ở một trong hai repo (mặc định `both`) |
| `install` | `--no-deps` | Bỏ qua `npm install` |
| `install` | `--no-config` | Không tạo `opencode.jsonc` |

`--repo PATH` là cờ toàn cục, đặt trước lệnh (`… --repo /path/to/clone install`), dùng để nhắm tới một clone khác và bỏ qua kiểm tra origin/nhánh dự kiến.

| Mã thoát | Ý nghĩa |
|---|---|
| `0` | Thành công / đã cập nhật xong |
| `10` | Có bản cập nhật (`status`) — chạy `install` |
| `11` | Cần quyết định thủ công |
| `20` | Lỗi điều kiện tiên quyết (sai origin/nhánh, detached HEAD, merge/rebase đang dở…) |

## 🔒 An toàn khi cập nhật

- Script **chỉ fast-forward**. Cây có thay đổi cục bộ (`dirty`), nhánh phân kỳ (`diverged`), xung đột file untracked (`untracked-clash`), commit cục bộ chưa push (`ahead-only`) hoặc merge/rebase đang dở sẽ dừng lại để người dùng quyết định.
- Script không tự động `stash`, `reset`, `clean`, `checkout` hay giải quyết xung đột; không stage, commit hoặc push. Không dùng `git reset --hard`, `git checkout -- .`, `git clean -fd` hoặc `git stash drop` khi chưa có phê duyệt từng đường dẫn.
- Không ghi đè `opencode.jsonc`, `cli.json`, `service.json`, `local/`; không xoá `node_modules` (`npm install` chỉ chạy khi thiếu hoặc manifest thay đổi).
- Không sửa file agent, skill hoặc plugin trong lúc cài/cập nhật.
- Chỉ báo cài thành công khi lệnh trả **exit code 0**. Nếu có lỗi hoặc trạng thái cần xử lý thủ công, nêu đúng nguyên nhân và bước tiếp theo; không tự ý reset, clean, stash hoặc ghi đè dữ liệu cục bộ.

Quy trình xử lý thủ công chi tiết nằm trong [`skills/c4f-update/references/manual-update.md`](skills/c4f-update/references/manual-update.md).

## ⚙️ Cấu hình cục bộ

- `opencode.jsonc` chứa thiết lập riêng của máy và không được đưa vào Git. Giữ bản sao lưu nếu cần; script chỉ tạo file khi chưa có và không ghi đè.
- `cli.json` và `service.json` là credentials do OpenCode CLI tạo, không đến từ Git.
- `local/` được gitignore và dùng cho dữ liệu runtime.

## 🩺 Xử lý sự cố

- Nếu skill không được nhận diện, kiểm tra `~/.agents/skills` rồi chạy lại `install --only skills`.
- Nếu `status` báo `dirty`, `diverged`, `untracked-clash` hoặc `ahead-only`, làm theo [hướng dẫn xử lý thủ công](skills/c4f-update/references/manual-update.md).
