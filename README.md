<div align="center">

# ⚙️ C4F OpenCode Config

**Bộ cấu hình OpenCode 2.x cho phát triển và nghiên cứu — agent, skill, plugin và công cụ hỗ trợ.**

[![OpenCode 2.x](https://img.shields.io/badge/OpenCode-2.x-1f6feb?style=for-the-badge)](https://opencode.ai)
[![Phiên bản](https://img.shields.io/badge/version-3.3.0-2ea043?style=for-the-badge)](package.json)
[![Giấy phép MIT](https://img.shields.io/badge/license-MIT-yellow?style=for-the-badge)](LICENSE)
[![Hướng dẫn cài đặt](https://img.shields.io/badge/install-guide-8957e5?style=for-the-badge)](INSTALLATION.md)

**[📦 Cài đặt & cập nhật](INSTALLATION.md)** · **[🧩 Bản đồ thành phần](#-bản-đồ-thành-phần)** · **[🔄 Cập nhật thủ công](skills/c4f-update/references/manual-update.md)**

</div>

---

## 🎯 Tổng quan

**C4F OpenCode Config** là cấu hình OpenCode 2.x gồm các agent chuyên biệt, skill quy trình, plugin native và công cụ hỗ trợ phát triển, nghiên cứu. Cấu hình được tổ chức để:

- chia công việc thành các **wave song song** hoặc **phiên nghiên cứu có kiểm chứng**;
- tái sử dụng phiên subagent và chọn model dựa trên dữ liệu runtime;
- tra cứu code/docs, theo dõi model và cập nhật cấu hình an toàn.

## ✨ Tính năng chính

- 🐝 **Swarm peer-to-peer** — agent phối hợp qua board và nhắn tin trực tiếp, có công cụ chờ đồng bộ (`swarm`, `post_message`, `read_board`, `swarm_wait`), lệnh `/swarm` và agent `swarm/<id>` được tạo theo phiên.
- 🤖 **Bộ agent cấu hình sẵn** — agent triển khai theo quy trình lập kế hoạch, thực thi theo từng phần và review; agent nghiên cứu chia nhiệm vụ, thu thập nguồn và kiểm chứng kết luận. Có agent chuyên biệt cho phân tích, phản biện, review, worker và tìm nguồn web.
- 🔎 **Tìm kiếm code/docs** — công cụ `code_retrieval` dùng Tree-sitter AST + BM25 trên chỉ mục SQLite FTS5, hỗ trợ Java, TypeScript/JavaScript, Python, YAML, Markdown, JSON, HTML, CSS và XML.
- 🔌 **Plugin đi kèm**
  - `c4f-plugin`: swarm, `code_retrieval`, kiểm tra cập nhật repo và Decision Port API cho plugin nội bộ.
  - `model-insights`: tra cứu model đang khả dụng, giá, biến thể và metadata gợi ý theo loại tác vụ. Plugin chỉ đọc thông tin, không tự thay đổi hay lọc danh sách model.
- 🛠️ **Skill bổ trợ** — `agent-team` điều phối subagent và tái sử dụng phiên (chọn `model` tùy chọn khi cần model/family khác); `c4f-agent-optimize` audit/refactor cấu hình agent; `metric` đọc số liệu phiên OpenCode qua HTTP API chính thức.
- 🔄 **Cài đặt và cập nhật an toàn** — một lệnh bootstrap/cập nhật cấu hình cùng repo skills; chỉ fast-forward và dừng khi phát hiện thay đổi cục bộ cần xử lý.

## 🧩 Bản đồ thành phần

| Đường dẫn | Thành phần | Vai trò |
|---|---|---|
| [`agents/`](agents/) | Agent definitions | Agent triển khai (`slaves/`), nghiên cứu (`research`) và `unrestricted` |
| [`skills/agent-team/`](skills/agent-team/) | Skill | Điều phối subagent đa model, tái sử dụng `sessionID`, xử lý lỗi và dừng |
| [`skills/c4f-update/`](skills/c4f-update/) | Skill + script | Cài đặt, kiểm tra và cập nhật hai repo C4F |
| [`skills/c4f-agent-optimize/`](skills/c4f-agent-optimize/) | Skill + script | Audit, refactor và chấm điểm cấu hình multi-agent |
| [`skills/metric/`](skills/metric/) | Skill + CLI | Số liệu phiên: token delta, throughput, latency |
| [`plugins/c4f-plugin/`](plugins/c4f-plugin/) | Plugin | Swarm, `code_retrieval`, kiểm tra cập nhật, Decision Port API |
| [`plugins/model-insights/`](plugins/model-insights/) | Plugin | Tra cứu model read-only: khả dụng, giá, biến thể, metadata gợi ý |
| [`plugins/opencode-mcp/`](plugins/opencode-mcp/) | Plugin + Proxy | MCP server nhúng theo vòng đời OpenCode service (Streamable HTTP + `bin/mcp-stdio.js` proxy) |
| [`cross-harness/`](cross-harness/) | Skill + TUI | Skill `opencode` (MCP) và `sync.py` đồng bộ skill + cấu hình MCP sang Claude Code, Codex, Antigravity |
| [`package.json`](package.json) | Dependencies | Khai báo package và dependency npm cho repo |
| `opencode.jsonc` | Cấu hình cục bộ | Thiết lập riêng của máy, không được đưa vào Git |

### Agent theo vai trò

| Agent | Vai trò | Subagent |
|---|---|---|
| `slaves/planner` | Lập kế hoạch đối kháng, kiểm chứng và tạo blueprint | `analyzer`, `critic` (gồm mode `RIVAL`), `webscout` |
| `slaves/builder` | Thực thi theo wave, kiểm chứng kết quả tích hợp | `scout`, `worker`, `reviewer` |
| `research` | Nghiên cứu đa nguồn với `Depth` `quick`/`standard`/`deep` | `scout`, `researcher`, `auditor` |
| `unrestricted` | Agent primary đa dụng với quyền build-level, không có instruction body | — |

Lead tự xử lý việc nhỏ, chỉ gọi subagent khi có lợi thật về tính song song hoặc cần góc nhìn độc lập; mỗi lead chạy được như một peer swarm (`mode: all`). Việc nặng, nhiều luồng nên dùng `/swarm`.

Agent được nhận diện theo đường dẫn, ví dụ `slaves/builder` và `research`. Chi tiết vai trò nằm trong từng file ở [`agents/`](agents/).

## 🚀 Bắt đầu

> [!TIP]
> Hướng dẫn cài đặt, cập nhật, xử lý trạng thái Git và cấu hình cục bộ nằm trong **[INSTALLATION.md](INSTALLATION.md)**.

- [Cài đặt thủ công hoặc bằng AI agent](INSTALLATION.md)
- [Kiểm tra và cập nhật cấu hình](INSTALLATION.md)
- [Quy trình cập nhật thủ công khi có thay đổi cục bộ](skills/c4f-update/references/manual-update.md)

## 📄 Giấy phép

Phát hành theo giấy phép [MIT](LICENSE) © MaiTheHao.
