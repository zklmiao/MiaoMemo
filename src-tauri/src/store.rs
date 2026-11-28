//! Note model and persistence for MiaoMemo.
//!
//! The store keeps the whole database in memory and coalesces disk writes with
//! a 250ms debounce. Writes are atomic (`notes.json.tmp` -> `notes.json`), and
//! corrupt or structurally invalid files are copied aside before recovery.

use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub const DEFAULT_NOTE_WIDTH: f64 = 300.0;
pub const DEFAULT_NOTE_HEIGHT: f64 = 350.0;
pub const SHADED_NOTE_HEIGHT: f64 = 36.0;
pub const MIN_EXPANDED_HEIGHT: f64 = 180.0;
pub const FLUSH_DELAY_MS: u64 = 250;
pub const HUB_WINDOW_LABEL: &str = "hub";

const MIN_NOTE_WIDTH: f64 = 100.0;
const MIN_NOTE_HEIGHT: f64 = 100.0;
const SHADE_CAPTURE_MIN_HEIGHT: f64 = 120.0;
const VALID_COLORS: [&str; 7] = [
    "white", "yellow", "pink", "blue", "green", "purple", "dark",
];
const VALID_OPACITY_PRESETS: [&str; 3] = ["solid", "translucent", "frosted"];
const VALID_SKINS: [&str; 4] = ["receipt", "street", "luggage", "retro"];
const VALID_DOCK_EDGES: [&str; 2] = ["left", "right"];

/// Payload limits for renderer-supplied note updates. They sit far above
/// normal sticky-note usage but bound pathological payloads.
pub const MAX_PAGES: usize = 200;
pub const MAX_PAGE_TITLE_CHARS: usize = 200;
pub const MAX_PAGE_CONTENT_CHARS: usize = 100_000;

fn valid_page(page: &Page) -> bool {
    page.title.chars().count() <= MAX_PAGE_TITLE_CHARS
        && page.content.chars().count() <= MAX_PAGE_CONTENT_CHARS
}

fn validate_update_fields(fields: &UpdateNoteFields) -> bool {
    if let Some(pages) = &fields.pages {
        if pages.is_empty() || pages.len() > MAX_PAGES {
            return false;
        }
        if !pages.iter().all(valid_page) {
            return false;
        }
    }
    if let Some(color) = &fields.color {
        if !is_valid_color(color) {
            return false;
        }
    }
    if let Some(opacity_preset) = &fields.opacity_preset {
        if !is_valid_opacity_preset(opacity_preset) {
            return false;
        }
    }
    if let Some(skin) = &fields.skin {
        if !is_valid_skin(skin) {
            return false;
        }
    }
    if let Some(Some(edge)) = &fields.dock_edge {
        if !is_valid_dock_edge(edge) {
            return false;
        }
    }
    true
}

const WELCOME_CONTENT: &str = r#"轻快桌面悬浮便签，写完即走、实时保存。点击底栏 `1 / 3` 或按 `Ctrl+]` 翻页查看完整指南、全部快捷键与彩蛋。

## 四套皮肤 × 七色主题 × 三档透度
- **切换入口**：点击左上角颜色/页码胶囊（如 `NO.01 · 实纸`）或右键菜单，自由搭配 **4 套皮肤 × 7 色（经典白/暖阳黄/蜜桃粉/晴空蓝/薄荷绿/薰衣紫/墨夜深色） × 实纸/轻透/磨砂**
- **01 热敏小票**：金属出票槽 + 针打方头图标 + `PIN / PINNED` 印章 + 底部锯齿撕纸边；页码显示 `NO.01 · 实纸`；全勾待办盖「**完结 · MIAO**」朱砂印章
- **02 街头磁带**：斜纹警戒带 + 硬投影卡座键 + 微斜亮粉 `★ PIN!` 贴纸 + 机能橙关闭键；页码显示 `SIDE 01/03`；计时胶囊带 **`REC`** 红点；全勾贴「**★ ALL CLEAR!**」贴纸
- **03 黄铜吊牌**：八角斜切 + 顶部镂空黄铜孔（**顶栏仅 3 个阴刻图标，点铜孔穿红绳置顶**）；页码显示 `TAG 01/03 · 实纸`；全勾盖「**✓ CHECKED**」火漆邮戳
- **05 复古像素**：网点阴影 + 扫描线顶栏 + 1-Bit 像素图标 + `□ / ■` 锁框；页码显示 `MiaoMemo 1/3`；底栏小黑猫三态彩蛋：日常 `=^..^=` · 全勾 `=^･ω･^= ♪` · 响铃 `=^ÒωÓ^= !`

## 行内互动（预览态直接点）
- [ ] **待办清单**：点击选框勾选，底栏 SVG 圆环实时统计进度，全部勾选触发预览态皮肤盖章/变脸彩蛋
- [x] **任务联动计时**：已完成行自动暂停 @15m （取消勾选恢复，双击重置，到点单击确认；支持 `@14:30` 时刻）
- **代码胶囊**：单击 `Ctrl+K` 一键复制并高亮 `✓`，不误入编辑态
- **短链胶囊**：左键点击 https://github.com/zklmiao/MiaoMemo 浏览器打开，**右键**直接复制完整链接"#;

const WELCOME_PAGE_2_CONTENT: &str = r#"## 窗口悬浮、卷起与贴边
- **拖拽与贴边**：按住顶栏（含小票出票槽 / 磁带警戒带）拖拽；拖至屏幕左右缘 `≤ 8px` 或点 **贴边** 收纳为 `26px` 垂直书签耳，鼠标移入滑出
- **卷起标题条（Shade）**：双击顶栏或按 `Ctrl+Shift+S` / `Alt+↑` 收起为 `36px` 标题条（`Alt+↓` 展开）
- **始终置顶**：顶栏 `PIN` / `★ PIN!` / `□`、快捷键 `Ctrl+Shift+P`（或 `03` 吊牌点击黄铜孔穿红绳）锁定最前；点 `×` 隐藏到托盘（空白页自动清理）

## 连环收集 & 多页活页本
- **剪贴板收集（连环模式）**：开启顶栏收集钮后，外部每次 `Ctrl+C` 自动追加到当前页底部并高亮（待办页自动续接 `- [ ] `，内置防自激去重）
- **多页管理**：`Ctrl+T` 新建页、`Ctrl+[` / `Ctrl+]` 上下翻页；目录支持拖拽、`↑↓/Home/End`、`Enter/Space` 跳转、`Alt+↑/↓` 调序、复制本页与 **拆分当前页为独立便签**
- **删页撤销**：删除页面后 **5 秒内** 可点 Toast 提示或按 `Ctrl+Z` 原位恢复
- **右键 / 菜单键**：右键或 `Shift+F10` / `ContextMenu` 唤出菜单（新建、复制本页、清理已完成、拆页、换肤换色、透度、删除、退出）"#;

const WELCOME_PAGE_3_CONTENT: &str = r#"## Note Hub 总览、托盘与全局热键
- `Ctrl+Alt+K` / 便签内 `Ctrl+K` / **单击托盘**：打开 **Note Hub 总览**（跨页全文检索，按皮肤/颜色/置顶/隐藏/待办筛选，找回隐藏便签，切换整窗风格）
- **Hub 内导航**：`↑↓` 选择 · `Enter` 直达命中页 · `Esc` 关闭
- `Ctrl+Alt+N` / **双击托盘** / 便签内 `Ctrl+N`：随时新建便签
- `Ctrl+Alt+M`：全局一键呼出或隐藏全部便签

## 编辑器与排版快捷键
- **编辑 / 预览**：点击正文进入编辑，`Enter` 从标题跳入正文，按 `Esc` 退回预览（预览划词可直接 `Ctrl+C`）
- `Ctrl+B` / `Ctrl+I` / `Ctrl+L`：粗体 / 斜体 / 切换当前行 `- [ ] ` 待办
- `Enter` / `Shift+Enter`：列表与清单自动续行（空项回车退出）/ 项内普通换行
- `Tab` / `Shift+Tab`：列表缩进与反缩进（`0/2/4` 空格，最多 3 层）

## 数据安全与多端同步
- 仅本地保存于 `notes.json`（250ms 防抖原子写、损坏自动保留最多 10 份 `.bak`、支持 Electron 旧版迁移与 `MIAOMEMO_DATA_DIR` / `--user-data-dir=` 隔离）
- 托盘右键支持 **开机自启动**、**打开/更改数据目录**（指向网盘时请单设备串行使用，待同步完成后再打开另一台设备）"#;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Page {
    pub title: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub pages: Vec<Page>,
    #[serde(default)]
    pub current_page_index: usize,
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default = "default_opacity_preset")]
    pub opacity_preset: String,
    #[serde(default = "default_skin")]
    pub skin: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub is_pinned: bool,
    #[serde(default)]
    pub created_at: Option<u64>,
    #[serde(default)]
    pub updated_at: Option<u64>,
    #[serde(default)]
    pub is_shaded: bool,
    #[serde(default)]
    pub expanded_height: Option<f64>,
    #[serde(default)]
    pub dock_edge: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PageSummary {
    pub title: String,
    pub content_snippet: String,
    pub done_tasks: usize,
    pub total_tasks: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoteSummary {
    pub id: String,
    pub color: String,
    pub skin: String,
    pub is_pinned: bool,
    pub is_shaded: bool,
    pub is_open: bool,
    pub page_count: usize,
    pub updated_at: Option<u64>,
    pub done_tasks: usize,
    pub total_tasks: usize,
    pub pages: Vec<PageSummary>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DetachPageOutcome {
    pub source_note: Note,
    pub detached_note: Note,
}

pub fn count_tasks(text: &str) -> (usize, usize) {
    let mut total = 0usize;
    let mut done = 0usize;
    for line in text.lines() {
        let trimmed = line.trim_start();
        let Some(after_dash) = trimmed.strip_prefix('-') else {
            continue;
        };
        let bytes = after_dash.trim_start().as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'[' && bytes[2] == b']' {
            match bytes[1] {
                b' ' => total += 1,
                b'x' | b'X' => {
                    total += 1;
                    done += 1;
                }
                _ => {}
            }
        }
    }
    (done, total)
}

const HUB_SEARCH_CONTENT_MAX_CHARS: usize = 4000;

fn extract_page_snippet(content: &str, lower_query: Option<&str>) -> (String, bool) {
    let trimmed = content.trim();
    let Some(q) = lower_query else {
        return (
            trimmed.chars().take(HUB_SEARCH_CONTENT_MAX_CHARS).collect(),
            false,
        );
    };
    let lower_content = trimmed.to_lowercase();
    let Some(byte_idx) = lower_content.find(q) else {
        return (
            trimmed.chars().take(HUB_SEARCH_CONTENT_MAX_CHARS).collect(),
            false,
        );
    };
    let approx_char = lower_content[..byte_idx].chars().count();
    let q_chars = q.chars().count();
    let start_char = if approx_char + q_chars < HUB_SEARCH_CONTENT_MAX_CHARS {
        0
    } else {
        approx_char.saturating_sub(HUB_SEARCH_CONTENT_MAX_CHARS / 3)
    };
    let snippet: String = trimmed
        .chars()
        .skip(start_char)
        .take(HUB_SEARCH_CONTENT_MAX_CHARS)
        .collect();
    (snippet, true)
}

pub fn build_note_summaries<F>(notes: &[Note], is_open: F) -> Vec<NoteSummary>
where
    F: Fn(&str) -> bool,
{
    search_note_summaries(notes, is_open, "")
}

/// Searches full `page.title` and full `page.content` (not limited to
/// `HUB_SEARCH_CONTENT_MAX_CHARS`), returning matching summaries with a
/// match-centered `content_snippet` window for display and highlighting.
pub fn search_note_summaries<F>(notes: &[Note], is_open: F, query: &str) -> Vec<NoteSummary>
where
    F: Fn(&str) -> bool,
{
    let normalized_q = query.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower_q = if normalized_q.is_empty() {
        None
    } else {
        Some(normalized_q.to_lowercase())
    };

    let mut summaries: Vec<NoteSummary> = notes
        .iter()
        .filter_map(|note| {
            let mut note_done = 0usize;
            let mut note_total = 0usize;
            let mut any_page_matched = lower_q.is_none();

            let pages: Vec<PageSummary> = note
                .pages
                .iter()
                .map(|page| {
                    let (done, total) = count_tasks(&page.content);
                    note_done += done;
                    note_total += total;
                    let title = if !page.title.trim().is_empty() {
                        page.title.trim().to_string()
                    } else {
                        extract_title_from_text(&page.content)
                    };
                    let title_matched = lower_q
                        .as_deref()
                        .is_some_and(|q| page.title.to_lowercase().contains(q));
                    let (content_snippet, body_matched) =
                        extract_page_snippet(&page.content, lower_q.as_deref());
                    if title_matched || body_matched {
                        any_page_matched = true;
                    }
                    PageSummary {
                        title,
                        content_snippet,
                        done_tasks: done,
                        total_tasks: total,
                    }
                })
                .collect();

            if !any_page_matched {
                return None;
            }

            Some(NoteSummary {
                id: note.id.clone(),
                color: note.color.clone(),
                skin: note.skin.clone(),
                is_pinned: note.is_pinned,
                is_shaded: note.is_shaded,
                is_open: is_open(&note.id),
                page_count: pages.len(),
                updated_at: note.updated_at,
                done_tasks: note_done,
                total_tasks: note_total,
                pages,
            })
        })
        .collect();

    summaries.sort_by(|a, b| {
        b.is_pinned
            .cmp(&a.is_pinned)
            .then_with(|| b.updated_at.unwrap_or(0).cmp(&a.updated_at.unwrap_or(0)))
            .then_with(|| a.id.cmp(&b.id))
    });

    summaries
}

fn default_color() -> String {
    "white".to_string()
}

pub fn default_opacity_preset() -> String {
    "solid".to_string()
}

pub fn is_valid_opacity_preset(preset: &str) -> bool {
    VALID_OPACITY_PRESETS.contains(&preset)
}

pub fn default_skin() -> String {
    "receipt".to_string()
}

pub fn is_valid_skin(skin: &str) -> bool {
    VALID_SKINS.contains(&skin)
}

pub fn is_valid_dock_edge(edge: &str) -> bool {
    VALID_DOCK_EDGES.contains(&edge)
}

fn deserialize_optional_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: serde::Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    serde::Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Db {
    /// 0/缺失 = 旧版文件；加载时在内存中升级到 CURRENT_SCHEMA_VERSION，
    /// 下一次成功写盘时持久化。更高版本视为不兼容（见 load_db_from_disk）。
    #[serde(default)]
    pub schema_version: u32,
    pub notes: Vec<Note>,
}

/// Current notes.json schema version. Bump when the on-disk shape changes in
/// a way older builds cannot read.
pub const CURRENT_SCHEMA_VERSION: u32 = 1;

/// Corruption backups (`notes.json.corrupt-<millis>.bak`) retained per file.
pub const MAX_BACKUPS: usize = 10;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoreHealth {
    pub dirty: bool,
    pub read_only: bool,
    /// 后台写入线程失联（panic/通道关闭）：商店改为同步直写并保持可用。
    pub degraded: bool,
    pub last_success: Option<u64>,
    pub last_error: Option<String>,
    pub retry_count: u32,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateNoteFields {
    pub pages: Option<Vec<Page>>,
    pub current_page_index: Option<usize>,
    pub color: Option<String>,
    pub opacity_preset: Option<String>,
    pub skin: Option<String>,
    pub is_pinned: Option<bool>,
    pub is_shaded: Option<bool>,
    pub expanded_height: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_optional_nullable")]
    pub dock_edge: Option<Option<String>>,
}

#[derive(Debug)]
pub struct LoadOutcome {
    pub db: Db,
    pub needs_save: bool,
    pub skipped_notes: usize,
    pub repaired_ids: usize,
    pub backup_path: Option<PathBuf>,
    pub read_error: Option<String>,
    pub safe_to_write: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawNote {
    id: Option<String>,
    pages: Option<Vec<RawPage>>,
    current_page_index: Option<usize>,
    color: Option<String>,
    opacity_preset: Option<String>,
    skin: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    is_pinned: Option<bool>,
    is_collapsed: Option<bool>,
    created_at: Option<u64>,
    updated_at: Option<u64>,
    is_shaded: Option<bool>,
    expanded_height: Option<f64>,
    dock_edge: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawPage {
    Text(String),
    Object(Page),
}

impl RawNote {
    fn normalize(self) -> (Note, bool) {
        let mut changed = self.is_collapsed.is_some();

        let raw_pages = self.pages.unwrap_or_default();
        let pages: Vec<Page> = raw_pages
            .into_iter()
            .map(|page| match page {
                RawPage::Text(text) => {
                    changed = true;
                    Page {
                        title: extract_title_from_text(&text),
                        content: text,
                    }
                }
                RawPage::Object(page) => page,
            })
            .collect();

        let id = match self.id {
            Some(id) if is_valid_note_id(&id) => id,
            _ => {
                changed = true;
                make_note_id()
            }
        };

        let current_page_index = match self.current_page_index {
            Some(index) => {
                let max = pages.len().saturating_sub(1);
                if index > max {
                    changed = true;
                    max
                } else {
                    index
                }
            }
            None => 0,
        };

        let color = match self.color {
            Some(color) if is_valid_color(&color) => color,
            _ => {
                changed = true;
                default_color()
            }
        };

        let opacity_preset = match self.opacity_preset {
            Some(preset) if is_valid_opacity_preset(&preset) => preset,
            Some(_) => {
                changed = true;
                default_opacity_preset()
            }
            None => default_opacity_preset(),
        };

        let skin = match self.skin {
            Some(skin) if is_valid_skin(&skin) => skin,
            Some(_) => {
                changed = true;
                default_skin()
            }
            None => default_skin(),
        };

        let (x, x_changed) = sanitize_coordinate(self.x);
        let (y, y_changed) = sanitize_coordinate(self.y);
        let (width, width_changed) =
            sanitize_dimension(self.width, DEFAULT_NOTE_WIDTH, MIN_NOTE_WIDTH);
        let (height, height_changed) =
            sanitize_dimension(self.height, DEFAULT_NOTE_HEIGHT, MIN_NOTE_HEIGHT);
        changed |= x_changed || y_changed || width_changed || height_changed;

        let is_pinned = self.is_pinned.unwrap_or(false);
        let is_shaded = self.is_shaded.unwrap_or(false);
        let expanded_height = match self.expanded_height {
            Some(value) if value.is_finite() && value >= MIN_EXPANDED_HEIGHT => Some(value),
            Some(_) => {
                changed = true;
                None
            }
            None => None,
        };

        let dock_edge = match self.dock_edge {
            Some(edge) if is_valid_dock_edge(&edge) => Some(edge),
            Some(_) => {
                changed = true;
                None
            }
            None => None,
        };

        (
            Note {
                id,
                pages,
                current_page_index,
                color,
                opacity_preset,
                skin,
                x,
                y,
                width,
                height,
                is_pinned,
                created_at: self.created_at,
                updated_at: self.updated_at,
                is_shaded,
                expanded_height,
                dock_edge,
            },
            changed,
        )
    }
}

pub fn valid_expanded_height(value: Option<f64>) -> Option<f64> {
    value.filter(|h| h.is_finite() && *h >= MIN_EXPANDED_HEIGHT)
}

fn sanitize_coordinate(value: Option<f64>) -> (f64, bool) {
    match value {
        Some(value) if value.is_finite() => (value, false),
        Some(_) => (0.0, true),
        None => (0.0, true),
    }
}

fn sanitize_dimension(value: Option<f64>, fallback: f64, minimum: f64) -> (f64, bool) {
    match value {
        Some(value) if value.is_finite() && value >= minimum => (value, false),
        Some(_) => (fallback, true),
        None => (fallback, true),
    }
}

pub fn is_valid_color(color: &str) -> bool {
    VALID_COLORS.contains(&color)
}

/// Window labels (and therefore note ids) must be safe for Tauri and must not
/// collide with reserved window labels like `"hub"`.
pub fn is_valid_note_id(id: &str) -> bool {
    !id.is_empty()
        && id != HUB_WINDOW_LABEL
        && id.len() <= 120
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Title extraction shared with the frontend `extractTitleFromText`
/// (src/noteUtils.js): 只剥离开头的 Markdown 标记（标题 #、列表 -/*/+、复选框
/// [ ]、强调 * _ `），保留日期/连字符词内部的 `-`；整行仅由符号构成视为无标题。
/// 共享用例见 tests/test-title-extract.js 与本文件测试，两侧必须保持对齐。
pub fn extract_title_from_text(text: &str) -> String {
    let line = text.trim().split('\n').next().unwrap_or("").trim();
    if line.is_empty() {
        return String::new();
    }
    // 整行只有符号/空白（如 `---`、`***`）→ 无有效标题
    let symbol_only = line
        .chars()
        .all(|c| matches!(c, '#' | '*' | '`' | '_' | '-' | ' ' | '\t'));
    if symbol_only {
        return String::new();
    }

    let mut current = line.to_string();
    for _ in 0..3 {
        let next = strip_trailing_markers(strip_leading_markers(&current)).to_string();
        if next == current {
            break;
        }
        current = next;
    }
    current.trim().chars().take(16).collect()
}

fn strip_leading_markers(s: &str) -> &str {
    let mut t = s;

    // ATX 标题：连续 `#` 后跟空白
    let after_hashes = t.trim_start_matches('#');
    if after_hashes.len() != t.len() {
        t = after_hashes.trim_start();
    }

    // 列表项：`-`/`*`/`+` 后跟至少一个空白
    if let Some(rest) = strip_list_marker(t) {
        t = rest;
    }

    // 待办复选框：`[ ]`/`[x]`/`[X]` 后跟空白
    if let Some(rest) = strip_checkbox(t) {
        t = rest;
    }

    // 前置强调/行内代码反引号
    t.trim_start_matches(['*', '_', '`'])
}

fn strip_list_marker(t: &str) -> Option<&str> {
    let bytes = t.as_bytes();
    if !matches!(bytes.first(), Some(b'-') | Some(b'*') | Some(b'+')) {
        return None;
    }
    match bytes.get(1) {
        Some(b' ') | Some(b'\t') => Some(t[1..].trim_start()),
        _ => None,
    }
}

fn strip_checkbox(t: &str) -> Option<&str> {
    let bytes = t.as_bytes();
    if bytes.first() != Some(&b'[') {
        return None;
    }
    match bytes.get(1) {
        Some(b' ') | Some(b'x') | Some(b'X') => {}
        _ => return None,
    }
    if bytes.get(2) != Some(&b']') {
        return None;
    }
    Some(t[3..].trim_start())
}

fn strip_trailing_markers(s: &str) -> &str {
    s.trim_end_matches(['*', '_', '`', ' ', '\t'])
}

pub fn is_note_empty(note: &Note) -> bool {
    note.pages.is_empty()
        || note
            .pages
            .iter()
            .all(|page| page.title.trim().is_empty() && page.content.trim().is_empty())
}

pub fn make_note_id() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let suffix = Uuid::new_v4().simple().to_string();
    format!("note-{millis}-{}", &suffix[..6])
}

pub fn create_default_note(id: String, x: f64, y: f64) -> Note {
    let now = now_millis();
    Note {
        id,
        pages: vec![Page {
            title: String::new(),
            content: String::new(),
        }],
        current_page_index: 0,
        color: default_color(),
        opacity_preset: default_opacity_preset(),
        skin: default_skin(),
        x,
        y,
        width: DEFAULT_NOTE_WIDTH,
        height: DEFAULT_NOTE_HEIGHT,
        is_pinned: false,
        created_at: Some(now),
        updated_at: Some(now),
        is_shaded: false,
        expanded_height: None,
        dock_edge: None,
    }
}

pub fn welcome_note(id: String, x: f64, y: f64) -> Note {
    let now = now_millis();
    Note {
        id,
        pages: vec![
            Page {
                title: "欢迎使用 MiaoMemo!".to_string(),
                content: WELCOME_CONTENT.to_string(),
            },
            Page {
                title: "窗口与多页管理".to_string(),
                content: WELCOME_PAGE_2_CONTENT.to_string(),
            },
            Page {
                title: "总览搜索与快捷键".to_string(),
                content: WELCOME_PAGE_3_CONTENT.to_string(),
            },
        ],
        current_page_index: 0,
        color: default_color(),
        opacity_preset: default_opacity_preset(),
        skin: default_skin(),
        x,
        y,
        width: DEFAULT_NOTE_WIDTH,
        height: DEFAULT_NOTE_HEIGHT,
        is_pinned: false,
        created_at: Some(now),
        updated_at: Some(now),
        is_shaded: false,
        expanded_height: None,
        dock_edge: None,
    }
}

/// Remove empty notes and ensure the database always has at least one note.
/// This also prevents the "empty database -> no window at all" startup case.
pub fn migrate_db(db: &mut Db, x: f64, y: f64) -> bool {
    let before = db.notes.len();
    db.notes
        .retain(|note| !note.pages.is_empty() && !is_note_empty(note));

    let mut changed = db.notes.len() != before;

    for note in &mut db.notes {
        let max = note.pages.len().saturating_sub(1);
        if note.current_page_index > max {
            note.current_page_index = max;
            changed = true;
        }
    }

    if db.notes.is_empty() {
        db.notes.push(welcome_note(make_note_id(), x, y));
        changed = true;
    }

    changed
}

fn timestamp_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("notes.json")
        .to_string()
}

fn tmp_path(path: &Path) -> PathBuf {
    path.with_file_name(format!("{}.tmp", file_name(path)))
}

pub fn atomic_write_file(path: &Path, content: &str) -> io::Result<()> {
    let tmp = tmp_path(path);
    {
        let mut file = File::create(&tmp)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn backup_corrupted_file(path: &Path) -> io::Result<PathBuf> {
    let backup = path.with_file_name(format!(
        "{}.corrupt-{}.bak",
        file_name(path),
        timestamp_millis()
    ));
    fs::copy(path, &backup)?;
    prune_backups(path, MAX_BACKUPS);
    Ok(backup)
}

/// 只保留最近 `keep` 份损坏备份，且仅匹配本应用创建的
/// `<file>.corrupt-<纯数字>.bak` 命名——其余文件一律不碰。
pub fn prune_backups(path: &Path, keep: usize) {
    let prefix = format!("{}.corrupt-", file_name(path));
    let dir = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
        _ => return,
    };
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };

    let mut backups: Vec<(PathBuf, (SystemTime, String))> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(&prefix) || !name.ends_with(".bak") {
            continue;
        }
        let stem = &name[prefix.len()..name.len() - ".bak".len()];
        if stem.is_empty() || !stem.bytes().all(|b| b.is_ascii_digit()) {
            continue; // 非本应用时间戳命名（如手工创建）→ 保守跳过
        }
        let modified = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .unwrap_or(UNIX_EPOCH);
        backups.push((entry.path(), (modified, name)));
    }

    if backups.len() <= keep {
        return;
    }
    // 最新在前；时间戳相同则按文件名比较（时间戳为等宽数字时即数值序）。
    backups.sort_by(|a, b| b.1.cmp(&a.1));
    for (backup, _) in backups.iter().skip(keep) {
        if let Err(error) = fs::remove_file(backup) {
            log::warn!("Failed to prune old backup {}: {error}", backup.display());
        }
    }
}

/// If the main file exists, a leftover `.tmp` is stale and can be removed.
/// If the main file is missing, a parseable `.tmp` is the newest copy and is
/// promoted instead of being deleted.
pub fn cleanup_stale_tmp(path: &Path) {
    let tmp = tmp_path(path);
    if !tmp.exists() {
        return;
    }

    if path.exists() {
        let _ = fs::remove_file(&tmp);
        return;
    }

    let parseable = fs::read_to_string(&tmp)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|value| value.get("notes").map(|notes| notes.is_array()))
        .unwrap_or(false);

    if parseable {
        let _ = fs::rename(&tmp, path);
    } else {
        let _ = fs::remove_file(&tmp);
    }
}

pub fn load_db_from_disk(path: &Path) -> LoadOutcome {
    if !path.exists() {
        return LoadOutcome {
            db: Db::default(),
            needs_save: false,
            skipped_notes: 0,
            repaired_ids: 0,
            backup_path: None,
            read_error: None,
            safe_to_write: true,
        };
    }

    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) => {
            let read_error = error.to_string();
            let backup_path = backup_corrupted_file(path).ok();
            log::error!(
                "Cannot read notes database at {}: {read_error}; backup={backup_path:?}",
                path.display()
            );
            return LoadOutcome {
                db: Db::default(),
                needs_save: false,
                skipped_notes: 0,
                repaired_ids: 0,
                backup_path,
                read_error: Some(read_error),
                safe_to_write: false,
            };
        }
    };

    let parsed: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(error) => {
            let backup_path = backup_corrupted_file(path).ok();
            log::error!("notes.json corrupted, backed up to {backup_path:?}: {error}");
            return LoadOutcome {
                db: Db::default(),
                needs_save: true,
                skipped_notes: 0,
                repaired_ids: 0,
                backup_path,
                read_error: None,
                safe_to_write: true,
            };
        }
    };

    // Future schema versions must never be silently downgraded or overwritten.
    let file_schema_version = parsed
        .get("schemaVersion")
        .and_then(|value| value.as_u64())
        .unwrap_or(0) as u32;
    if file_schema_version > CURRENT_SCHEMA_VERSION {
        let backup_path = backup_corrupted_file(path).ok();
        let message = format!(
            "notes.json schema version {file_schema_version} is newer than supported version {CURRENT_SCHEMA_VERSION}; refusing to overwrite it"
        );
        log::error!("{message}; backed up to {backup_path:?}");
        return LoadOutcome {
            db: Db::default(),
            needs_save: false,
            skipped_notes: 0,
            repaired_ids: 0,
            backup_path,
            read_error: Some(message),
            safe_to_write: false,
        };
    }

    let Some(notes_value) = parsed.get("notes").and_then(|notes| notes.as_array()) else {
        let backup_path = backup_corrupted_file(path).ok();
        log::error!("notes.json has invalid structure, backed up to {backup_path:?}");
        return LoadOutcome {
            db: Db::default(),
            needs_save: true,
            skipped_notes: 0,
            repaired_ids: 0,
            backup_path,
            read_error: None,
            safe_to_write: true,
        };
    };

    // 文件自带的版本号先落进内存库：0/缺失 = 旧版，随后统一升级。
    let mut db = Db {
        schema_version: file_schema_version,
        ..Default::default()
    };
    let mut needs_save = false;
    let mut skipped_notes = 0;

    for value in notes_value {
        match serde_json::from_value::<RawNote>(value.clone()) {
            Ok(raw_note) => {
                let (note, changed) = raw_note.normalize();
                needs_save |= changed;
                db.notes.push(note);
            }
            Err(_) => {
                skipped_notes += 1;
                needs_save = true;
            }
        }
    }

    // Duplicate ids would map two windows onto one note; keep the first id and
    // regenerate later duplicates. The original file is backed up below.
    let mut repaired_ids = 0usize;
    let mut seen_ids = std::collections::HashSet::new();
    for note in &mut db.notes {
        if seen_ids.insert(note.id.clone()) {
            continue;
        }
        loop {
            let candidate = make_note_id();
            if seen_ids.insert(candidate.clone()) {
                note.id = candidate;
                break;
            }
        }
        repaired_ids += 1;
        needs_save = true;
    }
    if repaired_ids > 0 {
        log::warn!("Repaired {repaired_ids} duplicate note id(s)");
    }

    // Legacy files carry no version; upgrade in memory and persist on the
    // next successful write.
    if db.schema_version == 0 {
        db.schema_version = CURRENT_SCHEMA_VERSION;
        needs_save = true;
    }

    let backup_path = if skipped_notes > 0 || repaired_ids > 0 {
        let backup = backup_corrupted_file(path).ok();
        log::error!(
            "notes.json needed repair ({skipped_notes} invalid note(s), {repaired_ids} duplicate id(s)), backed up to {backup:?}"
        );
        backup
    } else {
        None
    };

    LoadOutcome {
        db,
        needs_save,
        skipped_notes,
        repaired_ids,
        backup_path,
        read_error: None,
        safe_to_write: true,
    }
}

struct Inner {
    path: PathBuf,
    db: Db,
    dirty: bool,
    generation: u64,
    read_only: bool,
    frozen: bool,
    degraded: bool,
    last_success: Option<SystemTime>,
    last_error: Option<String>,
    retry_count: u32,
}

fn is_writable_locked(inner: &Inner) -> bool {
    !inner.read_only && !inner.frozen
}

/// 锁中毒恢复：另一线程在持锁期间 panic 会毒化 Mutex，但受保护的数据本身
/// 结构完好，直接取回数据而不是让调用方 panic。
fn lock_inner(inner: &Mutex<Inner>) -> std::sync::MutexGuard<'_, Inner> {
    inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub struct Store {
    inner: Arc<Mutex<Inner>>,
    tx: mpsc::Sender<u64>,
    health_tx: Option<mpsc::Sender<StoreHealth>>,
}

const BACKOFF_MS: [u64; 4] = [250, 1000, 5000, 30000];

fn backoff_delay(attempt: u32) -> Duration {
    let index = (attempt as usize).min(BACKOFF_MS.len() - 1);
    Duration::from_millis(BACKOFF_MS[index])
}

fn now_millis() -> u64 {
    millis_since_epoch(SystemTime::now())
}

fn millis_since_epoch(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn health_snapshot(inner: &Inner) -> StoreHealth {
    StoreHealth {
        dirty: inner.dirty,
        read_only: inner.read_only || inner.frozen,
        degraded: inner.degraded,
        last_success: inner.last_success.map(millis_since_epoch),
        last_error: inner.last_error.clone(),
        retry_count: inner.retry_count,
    }
}

fn publish_health(tx: &Option<mpsc::Sender<StoreHealth>>, health: StoreHealth) {
    if let Some(tx) = tx {
        let _ = tx.send(health);
    }
}

impl Store {
    #[cfg(test)]
    pub fn load(path: PathBuf) -> (Self, LoadOutcome) {
        let outcome = load_db_from_disk(&path);
        Self::from_outcome(path, outcome, None)
    }

    pub fn from_outcome(
        path: PathBuf,
        outcome: LoadOutcome,
        health_tx: Option<mpsc::Sender<StoreHealth>>,
    ) -> (Self, LoadOutcome) {
        let read_only = !outcome.safe_to_write;
        let inner = Arc::new(Mutex::new(Inner {
            path,
            db: outcome.db.clone(),
            dirty: outcome.needs_save,
            generation: 0,
            read_only,
            frozen: false,
            degraded: false,
            last_success: None,
            last_error: outcome.read_error.clone(),
            retry_count: 0,
        }));

        let (tx, rx) = mpsc::channel::<u64>();
        let worker_inner = Arc::clone(&inner);
        let worker_health_tx = health_tx.clone();

        thread::Builder::new()
            .name("miao-memo-store".to_string())
            .spawn(move || {
                while let Ok(mut generation) = rx.recv() {
                    thread::sleep(Duration::from_millis(FLUSH_DELAY_MS));

                    // Coalesce all requests that arrived during the delay.
                    while let Ok(newer) = rx.try_recv() {
                        generation = newer;
                    }

                    let mut guard = lock_inner(&worker_inner);
                    if guard.generation != generation
                        || !guard.dirty
                        || !is_writable_locked(&guard)
                    {
                        continue;
                    }

                    let mut attempt = 0u32;
                    loop {
                        if guard.generation != generation
                            || !guard.dirty
                            || !is_writable_locked(&guard)
                        {
                            break;
                        }

                        let target_path = guard.path.clone();
                        match write_db(&target_path, &guard.db) {
                            Ok(()) => {
                                guard.dirty = false;
                                guard.last_success = Some(SystemTime::now());
                                guard.last_error = None;
                                guard.retry_count = 0;
                                let health = health_snapshot(&guard);
                                drop(guard);
                                publish_health(&worker_health_tx, health);
                                break;
                            }
                            Err(error) => {
                                guard.retry_count = guard.retry_count.saturating_add(1);
                                guard.last_error = Some(error.to_string());
                                let health = health_snapshot(&guard);
                                let delay = backoff_delay(attempt);
                                attempt = attempt.saturating_add(1);
                                drop(guard);
                                log::error!(
                                    "Error writing notes database (retry in {:?}): {error}",
                                    delay
                                );
                                publish_health(&worker_health_tx, health);
                                thread::sleep(delay);
                                guard = lock_inner(&worker_inner);
                                if guard.generation != generation
                                    || !guard.dirty
                                    || !is_writable_locked(&guard)
                                {
                                    break;
                                }
                            }
                        }
                    }
                }
            })
            .expect("failed to spawn notes store worker");

        (
            Self {
                inner,
                tx,
                health_tx,
            },
            LoadOutcome {
                db: outcome.db,
                needs_save: outcome.needs_save,
                skipped_notes: outcome.skipped_notes,
                repaired_ids: outcome.repaired_ids,
                backup_path: outcome.backup_path,
                read_error: outcome.read_error,
                safe_to_write: outcome.safe_to_write,
            },
        )
    }

    pub fn from_read_error(
        path: PathBuf,
        error: String,
        health_tx: Option<mpsc::Sender<StoreHealth>>,
    ) -> Self {
        let outcome = LoadOutcome {
            db: Db::default(),
            needs_save: false,
            skipped_notes: 0,
            repaired_ids: 0,
            backup_path: None,
            read_error: Some(error),
            safe_to_write: false,
        };
        Self::from_outcome(path, outcome, health_tx).0
    }

    /// 通知后台写入线程。通道已关闭（worker panic/退出）时计划写入会静默
    /// 丢失，此时标记 degraded 并由调用线程直接落盘。
    fn send_generation(&self, generation: u64) {
        if self.tx.send(generation).is_err() {
            self.handle_worker_loss();
        }
    }

    fn handle_worker_loss(&self) {
        {
            let mut guard = lock_inner(&self.inner);
            if !guard.degraded {
                guard.degraded = true;
                log::error!("Store worker unavailable; falling back to direct writes");
            }
        }
        if let Err(error) = self.flush_now() {
            log::error!("Direct fallback write after worker loss failed: {error}");
        }
    }

    pub fn schedule(&self) {
        let (generation, became_dirty) = {
            let mut guard = lock_inner(&self.inner);
            if !is_writable_locked(&guard) {
                return;
            }
            let became_dirty = !guard.dirty;
            guard.dirty = true;
            guard.generation += 1;
            (guard.generation, became_dirty)
        };
        if became_dirty {
            self.publish_health();
        }
        self.send_generation(generation);
    }

    pub fn flush_now(&self) -> io::Result<bool> {
        let mut guard = lock_inner(&self.inner);
        if guard.read_only {
            let error = io::Error::other("notes database is read-only");
            guard.last_error = Some(error.to_string());
            let health = health_snapshot(&guard);
            drop(guard);
            self.publish_health_snapshot(health);
            return Err(error);
        }
        if guard.frozen || !guard.dirty {
            return Ok(false);
        }

        let target_path = guard.path.clone();
        match write_db(&target_path, &guard.db) {
            Ok(()) => {
                guard.dirty = false;
                guard.last_success = Some(SystemTime::now());
                guard.last_error = None;
                guard.retry_count = 0;
                let health = health_snapshot(&guard);
                drop(guard);
                self.publish_health_snapshot(health);
                Ok(true)
            }
            Err(error) => {
                guard.retry_count = guard.retry_count.saturating_add(1);
                guard.last_error = Some(error.to_string());
                let health = health_snapshot(&guard);
                drop(guard);
                self.publish_health_snapshot(health);
                Err(error)
            }
        }
    }

    /// Atomically flushes any pending changes to the active database and freezes
    /// the store against subsequent edits while a data-directory cutover completes.
    pub fn flush_and_freeze(&self) -> io::Result<()> {
        let mut guard = lock_inner(&self.inner);
        if guard.read_only {
            return Err(io::Error::other("notes database is read-only"));
        }
        if guard.dirty {
            let target_path = guard.path.clone();
            match write_db(&target_path, &guard.db) {
                Ok(()) => {
                    guard.dirty = false;
                    guard.last_success = Some(SystemTime::now());
                    guard.last_error = None;
                    guard.retry_count = 0;
                }
                Err(error) => {
                    guard.retry_count = guard.retry_count.saturating_add(1);
                    guard.last_error = Some(error.to_string());
                    let health = health_snapshot(&guard);
                    drop(guard);
                    self.publish_health_snapshot(health);
                    return Err(error);
                }
            }
        }
        guard.frozen = true;
        let health = health_snapshot(&guard);
        drop(guard);
        self.publish_health_snapshot(health);
        Ok(())
    }

    pub fn unfreeze(&self) {
        let mut guard = lock_inner(&self.inner);
        if !guard.frozen {
            return;
        }
        guard.frozen = false;
        let health = health_snapshot(&guard);
        drop(guard);
        self.publish_health_snapshot(health);
    }

    pub fn health(&self) -> StoreHealth {
        let guard = lock_inner(&self.inner);
        health_snapshot(&guard)
    }

    /// Reload the database after a startup read error, keeping the same store
    /// worker. On success the in-memory database is replaced and the caller can
    /// resume migration/window creation. On failure the store stays read-only.
    pub fn reload_from_disk(&self) -> LoadOutcome {
        let current_path = {
            let guard = lock_inner(&self.inner);
            guard.path.clone()
        };
        self.reload_from_path(current_path)
    }

    pub fn reload_from_path(&self, new_path: PathBuf) -> LoadOutcome {
        let outcome = load_db_from_disk(&new_path);
        let generation = {
            let mut guard = lock_inner(&self.inner);
            guard.path = new_path;
            guard.frozen = false;
            guard.read_only = !outcome.safe_to_write;
            guard.last_error = outcome.read_error.clone();
            if outcome.safe_to_write {
                guard.db = outcome.db.clone();
                guard.dirty = outcome.needs_save;
                guard.last_success = None;
                guard.retry_count = 0;
                guard.generation += 1;
                Some(guard.generation)
            } else {
                None
            }
        };
        if let Some(generation) = generation {
            self.send_generation(generation);
        }
        self.publish_health();
        outcome
    }

    fn publish_health(&self) {
        let health = self.health();
        self.publish_health_snapshot(health);
    }

    fn publish_health_snapshot(&self, health: StoreHealth) {
        publish_health(&self.health_tx, health);
    }

    pub fn get_note(&self, id: &str) -> Option<Note> {
        let guard = lock_inner(&self.inner);
        guard.db.notes.iter().find(|note| note.id == id).cloned()
    }

    pub fn all_notes(&self) -> Vec<Note> {
        let guard = lock_inner(&self.inner);
        guard.db.notes.clone()
    }

    pub fn add_note(&self, note: Note) -> bool {
        let generation = {
            let mut guard = lock_inner(&self.inner);
            if !is_writable_locked(&guard) {
                return false;
            }
            guard.db.notes.push(note);
            guard.dirty = true;
            guard.generation += 1;
            guard.generation
        };
        self.send_generation(generation);
        true
    }

    pub fn remove_note(&self, id: &str) -> bool {
        let generation = {
            let mut guard = lock_inner(&self.inner);
            if !is_writable_locked(&guard) {
                return false;
            }
            let before = guard.db.notes.len();
            guard.db.notes.retain(|note| note.id != id);
            if guard.db.notes.len() == before {
                return false;
            }
            guard.dirty = true;
            guard.generation += 1;
            guard.generation
        };
        self.send_generation(generation);
        true
    }

    pub fn remove_if_empty(&self, id: &str) -> bool {
        let mut guard = lock_inner(&self.inner);
        if !is_writable_locked(&guard) {
            return false;
        }
        let Some(note) = guard.db.notes.iter().find(|note| note.id == id) else {
            return false;
        };
        if !is_note_empty(note) {
            return false;
        }
        guard.db.notes.retain(|note| note.id != id);
        guard.dirty = true;
        guard.generation += 1;
        let generation = guard.generation;
        drop(guard);
        self.send_generation(generation);
        true
    }

    pub fn update_note(&self, id: &str, fields: &UpdateNoteFields) -> Option<Note> {
        if !validate_update_fields(fields) {
            return None;
        }
        let (snapshot, generation) = {
            let mut guard = lock_inner(&self.inner);
            if !is_writable_locked(&guard) {
                return None;
            }
            let note = guard.db.notes.iter_mut().find(|note| note.id == id)?;

            if let Some(pages) = &fields.pages {
                note.pages = pages.clone();
            }

            let max_index = note.pages.len().saturating_sub(1);
            match fields.current_page_index {
                Some(index) => note.current_page_index = index.min(max_index),
                None if note.current_page_index > max_index => {
                    note.current_page_index = max_index;
                }
                None => {}
            }

            if let Some(color) = &fields.color {
                if is_valid_color(color) {
                    note.color = color.clone();
                }
            }

            if let Some(opacity_preset) = &fields.opacity_preset {
                if is_valid_opacity_preset(opacity_preset) {
                    note.opacity_preset = opacity_preset.clone();
                }
            }

            if let Some(skin) = &fields.skin {
                if is_valid_skin(skin) {
                    note.skin = skin.clone();
                }
            }

            if let Some(is_pinned) = fields.is_pinned {
                note.is_pinned = is_pinned;
            }

            if let Some(is_shaded) = fields.is_shaded {
                note.is_shaded = is_shaded;
            }

            if let Some(expanded_height) = fields.expanded_height {
                note.expanded_height = valid_expanded_height(Some(expanded_height));
            }

            if let Some(dock_edge) = &fields.dock_edge {
                match dock_edge {
                    Some(edge) if is_valid_dock_edge(edge) => {
                        note.dock_edge = Some(edge.clone());
                    }
                    None => {
                        note.dock_edge = None;
                    }
                    _ => {}
                }
            }

            if fields.pages.is_some()
                || fields.color.is_some()
                || fields.opacity_preset.is_some()
                || fields.skin.is_some()
                || fields.is_pinned.is_some()
            {
                note.updated_at = Some(now_millis());
            }

            let snapshot = note.clone();
            guard.dirty = true;
            guard.generation += 1;
            (snapshot, guard.generation)
        };

        self.send_generation(generation);
        Some(snapshot)
    }

    #[cfg(test)]
    pub fn detach_page(
        &self,
        id: &str,
        page_index: usize,
        new_x: f64,
        new_y: f64,
    ) -> Result<Note, String> {
        self.detach_page_with_source(id, page_index, new_x, new_y)
            .map(|outcome| outcome.detached_note)
    }

    pub fn detach_page_with_source(
        &self,
        id: &str,
        page_index: usize,
        new_x: f64,
        new_y: f64,
    ) -> Result<DetachPageOutcome, String> {
        let (outcome, generation) = {
            let mut guard = lock_inner(&self.inner);
            if !is_writable_locked(&guard) {
                return Err("notes database is read-only".to_string());
            }

            let Some(pos) = guard.db.notes.iter().position(|note| note.id == id) else {
                return Err("note not found".to_string());
            };

            let page_count = guard.db.notes[pos].pages.len();
            if page_count <= 1 {
                return Err("cannot detach the only page".to_string());
            }
            if page_index >= page_count {
                return Err("page index out of bounds".to_string());
            }

            let new_id = loop {
                let candidate = make_note_id();
                if !guard.db.notes.iter().any(|note| note.id == candidate) {
                    break candidate;
                }
            };

            let now = now_millis();
            let detached_page = guard.db.notes[pos].pages.remove(page_index);
            let max_index = guard.db.notes[pos].pages.len().saturating_sub(1);
            if guard.db.notes[pos].current_page_index > max_index {
                guard.db.notes[pos].current_page_index = max_index;
            }
            guard.db.notes[pos].updated_at = Some(now);

            let color = guard.db.notes[pos].color.clone();
            let opacity_preset = guard.db.notes[pos].opacity_preset.clone();
            let skin = guard.db.notes[pos].skin.clone();
            let source_note = guard.db.notes[pos].clone();
            let safe_x = if new_x.is_finite() { new_x } else { 50.0 };
            let safe_y = if new_y.is_finite() { new_y } else { 50.0 };

            let detached_note = Note {
                id: new_id,
                pages: vec![detached_page],
                current_page_index: 0,
                color,
                opacity_preset,
                skin,
                x: safe_x,
                y: safe_y,
                width: DEFAULT_NOTE_WIDTH,
                height: DEFAULT_NOTE_HEIGHT,
                is_pinned: false,
                created_at: Some(now),
                updated_at: Some(now),
                is_shaded: false,
                expanded_height: None,
                dock_edge: None,
            };

            guard.db.notes.push(detached_note.clone());
            guard.dirty = true;
            guard.generation += 1;
            (
                DetachPageOutcome {
                    source_note,
                    detached_note,
                },
                guard.generation,
            )
        };

        self.send_generation(generation);
        Ok(outcome)
    }

    pub fn set_note_shaded(
        &self,
        id: &str,
        shaded: bool,
        current_height: Option<f64>,
    ) -> Option<Note> {
        let (snapshot, generation) = {
            let mut guard = lock_inner(&self.inner);
            if !is_writable_locked(&guard) {
                return None;
            }
            let note = guard.db.notes.iter_mut().find(|note| note.id == id)?;

            if shaded {
                if !note.is_shaded {
                    let candidate = current_height.unwrap_or(note.height);
                    if candidate.is_finite() && candidate >= SHADE_CAPTURE_MIN_HEIGHT {
                        note.expanded_height = Some(candidate.max(MIN_EXPANDED_HEIGHT));
                    } else if valid_expanded_height(note.expanded_height).is_none() {
                        note.expanded_height = valid_expanded_height(Some(note.height));
                    }
                    note.is_shaded = true;
                }
            } else {
                let restored = valid_expanded_height(note.expanded_height).unwrap_or(DEFAULT_NOTE_HEIGHT);
                note.height = restored;
                note.expanded_height = None;
                note.is_shaded = false;
            }

            let snapshot = note.clone();
            guard.dirty = true;
            guard.generation += 1;
            (snapshot, guard.generation)
        };

        self.send_generation(generation);
        Some(snapshot)
    }

    pub fn update_geometry(
        &self,
        id: &str,
        x: Option<f64>,
        y: Option<f64>,
        width: Option<f64>,
        height: Option<f64>,
    ) -> bool {
        let mut guard = lock_inner(&self.inner);
        if !is_writable_locked(&guard) {
            return false;
        }
        let Some(note) = guard.db.notes.iter_mut().find(|note| note.id == id) else {
            return false;
        };

        let mut changed = false;
        if let Some(value) = x {
            if value.is_finite() && note.x != value {
                note.x = value;
                changed = true;
            }
        }
        if let Some(value) = y {
            if value.is_finite() && note.y != value {
                note.y = value;
                changed = true;
            }
        }
        if !note.is_shaded {
            if let Some(value) = width {
                if value.is_finite() && value >= MIN_NOTE_WIDTH && note.width != value {
                    note.width = value;
                    changed = true;
                }
            }
            if let Some(value) = height {
                if value.is_finite() && value >= MIN_NOTE_HEIGHT && note.height != value {
                    note.height = value;
                    changed = true;
                }
            }
        }

        if !changed {
            return false;
        }

        guard.dirty = true;
        guard.generation += 1;
        let generation = guard.generation;
        drop(guard);
        self.send_generation(generation);
        true
    }

    pub fn migrate(&self, x: f64, y: f64) -> bool {
        let generation = {
            let mut guard = lock_inner(&self.inner);
            if !is_writable_locked(&guard) {
                return false;
            }
            if !migrate_db(&mut guard.db, x, y) {
                return false;
            }
            guard.dirty = true;
            guard.generation += 1;
            guard.generation
        };
        self.send_generation(generation);
        true
    }
}

fn write_db(path: &Path, db: &Db) -> io::Result<()> {
    // 落盘时盖当前版本号：旧版文件升级后的第一次写入即携带 schemaVersion。
    let mut stamped = db.clone();
    stamped.schema_version = CURRENT_SCHEMA_VERSION;
    let content = serde_json::to_string_pretty(&stamped).map_err(io::Error::other)?;
    atomic_write_file(path, &content)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("miao-memo-test-{}", Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn db_path(&self) -> PathBuf {
            self.0.join("notes.json")
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn note(id: &str, content: &str) -> Note {
        Note {
            id: id.to_string(),
            pages: vec![Page {
                title: String::new(),
                content: content.to_string(),
            }],
            current_page_index: 0,
            color: "white".to_string(),
            opacity_preset: default_opacity_preset(),
            skin: default_skin(),
            x: 10.0,
            y: 20.0,
            width: DEFAULT_NOTE_WIDTH,
            height: DEFAULT_NOTE_HEIGHT,
            is_pinned: false,
            created_at: None,
            updated_at: None,
            is_shaded: false,
            expanded_height: None,
            dock_edge: None,
        }
    }

    #[test]
    fn atomic_write_replaces_existing_file() {
        let temp = TempDir::new();
        let path = temp.db_path();
        atomic_write_file(&path, "one").unwrap();
        atomic_write_file(&path, "two").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "two");
        assert!(!tmp_path(&path).exists());
    }

    #[test]
    fn corrupt_json_is_backed_up_and_recovered() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(&path, "{corrupted!!!").unwrap();

        let outcome = load_db_from_disk(&path);
        assert!(outcome.db.notes.is_empty());
        assert!(outcome.needs_save);
        let backup = outcome.backup_path.expect("backup path");
        assert_eq!(fs::read_to_string(backup).unwrap(), "{corrupted!!!");
        assert_eq!(fs::read_to_string(&path).unwrap(), "{corrupted!!!");
    }

    #[test]
    fn structurally_invalid_notes_are_skipped_and_backed_up() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(
            &path,
            r#"{"notes":[{"id":"ok","pages":[{"title":"T","content":"C"}]},{"id":"bad","pages":{}}]}"#,
        )
        .unwrap();

        let outcome = load_db_from_disk(&path);
        assert_eq!(outcome.db.notes.len(), 1);
        assert_eq!(outcome.skipped_notes, 1);
        assert!(outcome.backup_path.is_some());
    }

    #[test]
    fn legacy_string_pages_are_migrated() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(
            &path,
            r##"{"notes":[{"id":"legacy","pages":["# Hello\nworld"],"color":"pink"}]}"##,
        )
        .unwrap();

        let outcome = load_db_from_disk(&path);
        assert_eq!(outcome.db.notes.len(), 1);
        let migrated = &outcome.db.notes[0];
        assert_eq!(migrated.pages[0].title, "Hello");
        assert_eq!(migrated.pages[0].content, "# Hello\nworld");
        assert_eq!(migrated.color, "pink");
        assert!(outcome.needs_save);
    }

    #[test]
    fn missing_or_empty_database_gets_a_welcome_note() {
        let mut db = Db::default();
        assert!(migrate_db(&mut db, 100.0, 100.0));
        assert_eq!(db.notes.len(), 1);
        assert!(db.notes[0].pages[0].title.contains("欢迎使用"));
        assert_eq!(db.notes[0].pages.len(), 3);
        let combined: String = db.notes[0]
            .pages
            .iter()
            .map(|p| p.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(combined.contains("@15m"));
        assert!(combined.contains("Note Hub"));
        assert!(combined.contains("剪贴板收集"));
        assert!(combined.contains("热敏小票"));
        assert!(combined.contains("街头磁带"));
        assert!(combined.contains("黄铜吊牌"));
        assert!(combined.contains("复古像素"));
        assert!(combined.contains("Ctrl+Shift+P"));
        assert!(combined.contains("Ctrl+Alt+K"));
    }

    #[test]
    fn empty_notes_are_removed_and_welcome_is_added() {
        let mut db = Db {
            notes: vec![Note {
                pages: vec![Page {
                    title: "  ".to_string(),
                    content: "\n".to_string(),
                }],
                ..note("empty", "")
            }],
            ..Db::default()
        };
        assert!(migrate_db(&mut db, 50.0, 50.0));
        assert_eq!(db.notes.len(), 1);
        assert!(db.notes[0].pages[0].title.contains("欢迎使用"));
    }

    #[test]
    fn cleanup_promotes_tmp_when_main_is_missing() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(tmp_path(&path), r#"{"notes":[]}"#).unwrap();
        cleanup_stale_tmp(&path);
        assert!(path.exists());
        assert!(!tmp_path(&path).exists());
    }

    #[test]
    fn cleanup_removes_tmp_when_main_exists() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(&path, r#"{"notes":[]}"#).unwrap();
        fs::write(tmp_path(&path), "half-written").unwrap();
        cleanup_stale_tmp(&path);
        assert_eq!(fs::read_to_string(&path).unwrap(), r#"{"notes":[]}"#);
        assert!(!tmp_path(&path).exists());
    }

    #[test]
    fn store_debounces_and_persists_note() {
        let temp = TempDir::new();
        let path = temp.db_path();
        let (store, _outcome) = Store::load(path.clone());
        store.add_note(note("debounced", "hello"));

        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        loop {
            if let Ok(raw) = fs::read_to_string(&path) {
                let db: Db = serde_json::from_str(&raw).unwrap();
                if db.notes.iter().any(|note| note.id == "debounced") {
                    break;
                }
            }
            assert!(
                std::time::Instant::now() < deadline,
                "debounced write did not reach disk"
            );
            thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn flush_now_is_a_noop_when_clean() {
        let temp = TempDir::new();
        let (store, _outcome) = Store::load(temp.db_path());
        assert!(!store.flush_now().unwrap());
    }

    #[test]
    fn update_note_clamps_page_index_with_on_disk_oracle() {
        let temp = TempDir::new();
        let (store, _outcome) = Store::load(temp.db_path());
        store.add_note(Note {
            pages: vec![
                Page {
                    title: "one".to_string(),
                    content: "a".to_string(),
                },
                Page {
                    title: "two".to_string(),
                    content: "b".to_string(),
                },
            ],
            ..note("multi", "")
        });

        let updated = store
            .update_note(
                "multi",
                &UpdateNoteFields {
                    current_page_index: Some(99),
                    ..UpdateNoteFields::default()
                },
            )
            .unwrap();

        assert_eq!(updated.current_page_index, 1);

        // On-disk oracle: the debounced write must land with the same values,
        // otherwise a dropped/failed write would still pass this test.
        store.flush_now().unwrap();
        let raw = fs::read_to_string(temp.db_path()).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        let stored = db.notes.iter().find(|note| note.id == "multi").unwrap();
        assert_eq!(stored.current_page_index, 1);
        assert_eq!(stored.color, "white");
    }

    #[test]
    fn update_note_rejects_invalid_color_without_mutation() {
        let temp = TempDir::new();
        let (store, _outcome) = Store::load(temp.db_path());
        store.add_note(note("colored", "keep"));

        let rejected = store.update_note(
            "colored",
            &UpdateNoteFields {
                color: Some("not-a-color".to_string()),
                ..UpdateNoteFields::default()
            },
        );
        assert!(rejected.is_none());

        store.flush_now().unwrap();
        let raw = fs::read_to_string(temp.db_path()).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        let stored = db.notes.iter().find(|note| note.id == "colored").unwrap();
        assert_eq!(stored.color, "white");
        assert_eq!(stored.pages[0].content, "keep");
    }

    #[test]
    fn unreadable_database_is_read_only_and_not_overwritten() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::create_dir(&path).unwrap();

        let outcome = load_db_from_disk(&path);
        assert!(!outcome.safe_to_write);
        assert!(outcome.read_error.is_some());
        assert!(path.is_dir(), "the unreadable path must stay untouched");

        let (store, outcome) = Store::load(path.clone());
        assert!(!outcome.safe_to_write);
        assert!(store.health().read_only);
        assert!(store.flush_now().is_err());
        assert!(!store.migrate(50.0, 50.0));
        assert!(store.all_notes().is_empty());
        assert!(path.is_dir(), "read-only mode must not replace the path");
    }

    #[test]
    fn flush_failure_keeps_dirty_and_retains_the_note() {
        let temp = TempDir::new();
        let blocker = temp.0.join("blocker");
        fs::write(&blocker, "not a directory").unwrap();
        let path = blocker.join("notes.json");

        let (store, outcome) = Store::load(path.clone());
        assert!(outcome.safe_to_write);
        store.add_note(note("keep", "hello"));

        let error = store.flush_now().expect_err("write must fail");
        assert!(!error.to_string().is_empty());
        assert!(store.get_note("keep").is_some());
        let health = store.health();
        assert!(health.dirty);
        assert!(health.last_error.is_some());
        assert!(!path.exists(), "failed write must not create the database");
    }

    #[test]
    fn reload_after_read_error_recovers_in_place() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::create_dir(&path).unwrap();

        let (store, outcome) = Store::load(path.clone());
        assert!(!outcome.safe_to_write);
        assert!(store.health().read_only);

        fs::remove_dir(&path).unwrap();
        fs::write(
            &path,
            r#"{"notes":[{"id":"recovered","pages":[{"title":"R","content":"x"}]}]}"#,
        )
        .unwrap();

        let outcome = store.reload_from_disk();
        assert!(outcome.safe_to_write);
        assert!(!store.health().read_only);
        assert!(store.get_note("recovered").is_some());
    }

    #[test]
    fn backoff_delays_are_bounded() {
        assert_eq!(backoff_delay(0), Duration::from_millis(250));
        assert_eq!(backoff_delay(1), Duration::from_millis(1000));
        assert_eq!(backoff_delay(2), Duration::from_millis(5000));
        assert_eq!(backoff_delay(3), Duration::from_millis(30000));
        assert_eq!(backoff_delay(99), Duration::from_millis(30000));
    }

    #[test]
    fn oversized_or_malformed_updates_are_rejected_without_mutation() {
        let temp = TempDir::new();
        let (store, _outcome) = Store::load(temp.db_path());
        store.add_note(note("guarded", "original"));

        let oversized = "x".repeat(MAX_PAGE_CONTENT_CHARS + 1);
        let rejected = store.update_note(
            "guarded",
            &UpdateNoteFields {
                pages: Some(vec![Page {
                    title: String::new(),
                    content: oversized,
                }]),
                ..UpdateNoteFields::default()
            },
        );
        assert!(rejected.is_none());

        let empty_pages = store.update_note(
            "guarded",
            &UpdateNoteFields {
                pages: Some(vec![]),
                ..UpdateNoteFields::default()
            },
        );
        assert!(empty_pages.is_none());

        let too_many = store.update_note(
            "guarded",
            &UpdateNoteFields {
                pages: Some(vec![
                    Page {
                        title: String::new(),
                        content: String::new(),
                    };
                    MAX_PAGES + 1
                ]),
                ..UpdateNoteFields::default()
            },
        );
        assert!(too_many.is_none());

        store.flush_now().unwrap();
        let raw = fs::read_to_string(temp.db_path()).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        let stored = db.notes.iter().find(|note| note.id == "guarded").unwrap();
        assert_eq!(stored.pages.len(), 1);
        assert_eq!(stored.pages[0].content, "original");
    }

    #[test]
    fn extract_title_preserves_hyphens_and_strips_leading_markers() {
        // 与 tests/test-title-extract.js 共享的用例；JS/Rust 两侧必须一致。
        let shared: &[(&str, &str)] = &[
            ("hello\nworld", "hello"),
            ("# 欢迎使用", "欢迎使用"),
            ("## 二级标题", "二级标题"),
            ("12345678901234567890", "1234567890123456"),
            ("---", ""),
            ("***", ""),
            ("  hi  ", "hi"),
            ("2026-10-27 会议记录", "2026-10-27 会议记录"),
            ("co-op 项目", "co-op 项目"),
            ("***重要***", "重要"),
            ("- [ ] 买牛奶", "买牛奶"),
            ("- 项目", "项目"),
            ("`代码`", "代码"),
            ("A-B *C* 测试", "A-B *C* 测试"),
        ];
        for (input, expected) in shared {
            assert_eq!(
                &extract_title_from_text(input),
                expected,
                "input: {input:?}"
            );
        }
        assert_eq!(extract_title_from_text(""), "");
    }

    #[test]
    fn duplicate_note_ids_are_repaired_with_unique_ids_and_backup() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(
            &path,
            r#"{"notes":[
                {"id":"dup","pages":[{"title":"first","content":"A"}]},
                {"id":"dup","pages":[{"title":"second","content":"B"}]}
            ]}"#,
        )
        .unwrap();

        let outcome = load_db_from_disk(&path);
        assert_eq!(outcome.db.notes.len(), 2);
        assert_eq!(outcome.repaired_ids, 1);
        assert!(outcome.needs_save);
        assert_eq!(
            outcome.db.notes[0].id, "dup",
            "first occurrence keeps its id"
        );
        assert_ne!(
            outcome.db.notes[1].id, "dup",
            "later duplicate is regenerated"
        );
        let backup = outcome
            .backup_path
            .expect("original file must be backed up");
        assert!(backup.exists());

        // 磁盘 oracle：修复后的库写回时 id 唯一。
        let (store, _outcome) = Store::load(path.clone());
        store.flush_now().unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        let ids: Vec<&str> = db.notes.iter().map(|note| note.id.as_str()).collect();
        assert_eq!(ids.len(), 2);
        assert_eq!(ids[0], "dup");
        assert_ne!(ids[0], ids[1]);
    }

    #[test]
    fn legacy_file_without_schema_version_is_upgraded_and_persisted() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(
            &path,
            r#"{"notes":[{"id":"legacy","pages":[{"title":"T","content":"C"}]}]}"#,
        )
        .unwrap();

        let outcome = load_db_from_disk(&path);
        assert!(outcome.safe_to_write);
        assert_eq!(
            outcome.db.schema_version, CURRENT_SCHEMA_VERSION,
            "upgraded in memory"
        );
        assert!(
            outcome.needs_save,
            "upgrade must be persisted on the next write"
        );

        let (store, _outcome) = Store::load(path.clone());
        store.flush_now().unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        assert_eq!(db.schema_version, CURRENT_SCHEMA_VERSION);
    }

    #[test]
    fn current_schema_version_loads_without_repair() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(
            &path,
            r#"{"schemaVersion":1,"notes":[{"id":"current","pages":[{"title":"T","content":"C"}],"currentPageIndex":0,"color":"white","x":10.0,"y":20.0,"width":300.0,"height":350.0,"isPinned":false}]}"#,
        )
        .unwrap();

        let outcome = load_db_from_disk(&path);
        assert!(outcome.safe_to_write);
        assert!(
            !outcome.needs_save,
            "clean current-version file must not need a rewrite"
        );
        assert_eq!(outcome.db.schema_version, 1);
        assert_eq!(outcome.db.notes.len(), 1);
    }

    #[test]
    fn future_schema_version_is_refused_without_overwrite() {
        let temp = TempDir::new();
        let path = temp.db_path();
        let original = r#"{"schemaVersion":99,"notes":[{"id":"future","pages":[{"title":"T","content":"C"}]}]}"#;
        fs::write(&path, original).unwrap();

        let outcome = load_db_from_disk(&path);
        assert!(!outcome.safe_to_write, "future version must be read-only");
        assert!(
            outcome.read_error.is_some(),
            "a compatibility error must be reported"
        );
        assert!(
            outcome.db.notes.is_empty(),
            "newer data must not be loaded or mutated"
        );
        assert!(outcome.backup_path.is_some());

        let (store, _outcome) = Store::load(path.clone());
        assert!(store.health().read_only);
        assert!(store.flush_now().is_err(), "must refuse to write");
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            original,
            "the future-version file must stay untouched"
        );
    }

    #[test]
    fn backup_pruning_keeps_newest_and_skips_unrelated_files() {
        let temp = TempDir::new();
        let path = temp.db_path();
        assert_eq!(MAX_BACKUPS, 10);

        // 12 份等长时间戳命名的备份（1000..1011，升序 = 从旧到新）。
        for stem in 1000..1012 {
            fs::write(
                temp.0.join(format!("notes.json.corrupt-{stem}.bak")),
                format!("backup {stem}"),
            )
            .unwrap();
        }
        // 非本应用时间戳命名 / 不同基名 / 普通备份：一律不得删除。
        fs::write(temp.0.join("notes.json.corrupt-latest.bak"), "manual").unwrap();
        fs::write(temp.0.join("other.json.corrupt-1005.bak"), "other").unwrap();
        fs::write(temp.0.join("notes.json.bak"), "plain").unwrap();

        prune_backups(&path, MAX_BACKUPS);

        for stem in 1002..1012 {
            assert!(
                temp.0
                    .join(format!("notes.json.corrupt-{stem}.bak"))
                    .exists(),
                "backup {stem} (newest {MAX_BACKUPS}) must survive"
            );
        }
        assert!(!temp.0.join("notes.json.corrupt-1000.bak").exists());
        assert!(!temp.0.join("notes.json.corrupt-1001.bak").exists());
        assert!(temp.0.join("notes.json.corrupt-latest.bak").exists());
        assert!(temp.0.join("other.json.corrupt-1005.bak").exists());
        assert!(temp.0.join("notes.json.bak").exists());
    }

    #[test]
    fn poisoned_lock_is_recovered_and_store_stays_usable() {
        let temp = TempDir::new();
        let path = temp.db_path();
        let (store, _outcome) = Store::load(path.clone());
        store.add_note(note("before", "v1"));

        let inner = Arc::clone(&store.inner);
        let panic_result = std::thread::spawn(move || {
            let _guard = inner.lock().unwrap();
            panic!("deliberate panic while holding the store lock");
        })
        .join();
        assert!(panic_result.is_err(), "the panic must poison the lock");

        // 读写路径不得 panic（lock_inner 恢复），数据照常落盘。
        let health = store.health();
        assert!(health.dirty);
        let updated = store.update_note(
            "before",
            &UpdateNoteFields {
                pages: Some(vec![Page {
                    title: String::new(),
                    content: "v2".to_string(),
                }]),
                ..UpdateNoteFields::default()
            },
        );
        assert!(updated.is_some());
        store.flush_now().unwrap();

        let raw = fs::read_to_string(&path).unwrap();
        assert!(raw.contains("v2"), "recovered store must still persist");
    }

    #[test]
    fn closed_worker_channel_degrades_and_writes_directly() {
        let temp = TempDir::new();
        let path = temp.db_path();
        let (tx, rx) = mpsc::channel::<u64>();
        drop(rx); // 模拟 worker 线程死亡 / 通道关闭

        let store = Store {
            inner: Arc::new(Mutex::new(Inner {
                path: path.clone(),
                db: Db::default(),
                dirty: false,
                generation: 0,
                read_only: false,
                frozen: false,
                degraded: false,
                last_success: None,
                last_error: None,
                retry_count: 0,
            })),
            tx,
            health_tx: None,
        };

        store.add_note(note("direct", "fallback"));

        let health = store.health();
        assert!(health.degraded, "worker loss must surface as degraded");
        assert!(
            !health.dirty,
            "the direct fallback flush must have completed"
        );

        // 磁盘 oracle：直写必须真的落盘。
        let raw = fs::read_to_string(&path).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        assert!(db.notes.iter().any(|note| note.id == "direct"));
        assert_eq!(db.schema_version, CURRENT_SCHEMA_VERSION);
    }

    #[test]
    fn documented_notes_json_examples_load_as_described() {
        let temp = TempDir::new();
        let path = temp.db_path();

        // README「数据格式」旧版示例（无 schemaVersion）。
        let legacy = r##"{
  "notes": [
    { "id": "note-old", "pages": ["# 旧版便签\n正文内容"] }
  ]
}"##;
        fs::write(&path, legacy).unwrap();
        let outcome = load_db_from_disk(&path);
        assert!(outcome.safe_to_write);
        assert!(outcome.needs_save, "legacy example must be upgraded");
        assert_eq!(outcome.db.schema_version, CURRENT_SCHEMA_VERSION);
        assert_eq!(outcome.db.notes[0].pages[0].title, "旧版便签");
        assert_eq!(outcome.db.notes[0].pages[0].content, "# 旧版便签\n正文内容");

        // README「数据格式」新版示例（schemaVersion: 1）。
        let current = r#"{
  "schemaVersion": 1,
  "notes": [
    {
      "id": "note-new",
      "pages": [{ "title": "标题", "content": "- [ ] 任务" }],
      "currentPageIndex": 0,
      "color": "yellow",
      "x": 120.0,
      "y": 90.0,
      "width": 300.0,
      "height": 350.0,
      "isPinned": false
    }
  ]
}"#;
        fs::write(&path, current).unwrap();
        let outcome = load_db_from_disk(&path);
        assert!(outcome.safe_to_write);
        assert!(
            !outcome.needs_save,
            "current example must load without rewrite"
        );
        assert_eq!(outcome.db.notes[0].pages[0].title, "标题");
    }

    #[test]
    fn legacy_notes_without_timestamps_or_shade_fields_load_cleanly() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(
            &path,
            r#"{"schemaVersion":1,"notes":[{"id":"old-v1","pages":[{"title":"T","content":"C"}],"currentPageIndex":0,"color":"blue","x":10.0,"y":20.0,"width":300.0,"height":350.0,"isPinned":true}]}"#,
        )
        .unwrap();

        let outcome = load_db_from_disk(&path);
        assert!(outcome.safe_to_write);
        assert!(!outcome.needs_save);
        let loaded = &outcome.db.notes[0];
        assert!(!loaded.is_shaded);
        assert_eq!(loaded.created_at, None);
        assert_eq!(loaded.updated_at, None);
        assert_eq!(loaded.expanded_height, None);
    }

    #[test]
    fn new_notes_populate_timestamps_and_update_note_bumps_updated_at() {
        let temp = TempDir::new();
        let path = temp.db_path();
        let (store, _outcome) = Store::load(path.clone());

        let created = create_default_note("timed-note".to_string(), 10.0, 20.0);
        let created_at = created.created_at.expect("created_at should be set");
        let initial_updated_at = created.updated_at.expect("updated_at should be set");
        assert!(initial_updated_at >= created_at);
        assert!(!created.is_shaded);

        store.add_note(created);
        thread::sleep(Duration::from_millis(5));
        let updated = store
            .update_note(
                "timed-note",
                &UpdateNoteFields {
                    color: Some("yellow".to_string()),
                    ..UpdateNoteFields::default()
                },
            )
            .unwrap();
        let next_updated_at = updated.updated_at.expect("updated_at after update");
        assert!(next_updated_at >= created_at);
        assert!(next_updated_at >= initial_updated_at);

        store.flush_now().unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        let stored = db.notes.iter().find(|n| n.id == "timed-note").unwrap();
        assert_eq!(stored.created_at, Some(created_at));
        assert_eq!(stored.updated_at, Some(next_updated_at));
    }

    #[test]
    fn shaded_note_preserves_expanded_height_across_geometry_updates() {
        let temp = TempDir::new();
        let path = temp.db_path();
        let (store, _outcome) = Store::load(path.clone());
        store.add_note(Note {
            height: 410.0,
            ..note("shade-me", "body")
        });

        let shaded = store.set_note_shaded("shade-me", true, Some(410.0)).unwrap();
        assert!(shaded.is_shaded);
        assert_eq!(shaded.expanded_height, Some(410.0));
        assert_eq!(shaded.height, 410.0);

        // Position moves still persist, while shaded height/width updates must not corrupt expandedHeight.
        assert!(store.update_geometry("shade-me", Some(42.0), Some(84.0), Some(320.0), Some(36.0)));
        assert!(!store.update_geometry("shade-me", None, None, Some(320.0), Some(200.0)));

        store.flush_now().unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        let stored = db.notes.iter().find(|n| n.id == "shade-me").unwrap();
        assert!(stored.is_shaded);
        assert_eq!(stored.expanded_height, Some(410.0));
        assert_eq!(stored.height, 410.0);
        assert_eq!(stored.x, 42.0);
        assert_eq!(stored.y, 84.0);

        let unshaded = store.set_note_shaded("shade-me", false, None).unwrap();
        assert!(!unshaded.is_shaded);
        assert_eq!(unshaded.height, 410.0);
        assert_eq!(unshaded.expanded_height, None);

        // Invalid/too-small expandedHeight falls back to DEFAULT_NOTE_HEIGHT.
        store.update_note(
            "shade-me",
            &UpdateNoteFields {
                is_shaded: Some(true),
                expanded_height: Some(100.0),
                ..UpdateNoteFields::default()
            },
        );
        let fallback = store.set_note_shaded("shade-me", false, None).unwrap();
        assert!(!fallback.is_shaded);
        assert_eq!(fallback.height, DEFAULT_NOTE_HEIGHT);
    }

    #[test]
    fn note_summaries_sort_pinned_first_then_updated_desc_and_count_tasks() {
        let notes = vec![
            Note {
                id: "note-old".to_string(),
                updated_at: Some(100),
                is_pinned: false,
                pages: vec![Page {
                    title: String::new(),
                    content: "# 老笔记\n- [x] done\n- [ ] todo".to_string(),
                }],
                ..note("note-old", "")
            },
            Note {
                id: "note-new".to_string(),
                updated_at: Some(500),
                is_pinned: false,
                pages: vec![
                    Page {
                        title: "第一页".to_string(),
                        content: "- [x] 1".to_string(),
                    },
                    Page {
                        title: String::new(),
                        content: "第二页正文\n- [ ] 2\n- [X] 3".to_string(),
                    },
                ],
                ..note("note-new", "")
            },
            Note {
                id: "note-pinned".to_string(),
                updated_at: Some(200),
                is_pinned: true,
                pages: vec![Page {
                    title: "置顶".to_string(),
                    content: "内容".to_string(),
                }],
                ..note("note-pinned", "")
            },
        ];

        let summaries = build_note_summaries(&notes, |id| id == "note-new");
        let ids: Vec<&str> = summaries.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["note-pinned", "note-new", "note-old"]);

        let multi = summaries.iter().find(|s| s.id == "note-new").unwrap();
        assert!(multi.is_open);
        assert_eq!(multi.page_count, 2);
        assert_eq!(multi.done_tasks, 2);
        assert_eq!(multi.total_tasks, 3);
        assert_eq!(multi.pages[0].title, "第一页");
        assert_eq!(multi.pages[1].title, "第二页正文");
    }

    #[test]
    fn is_note_label_collision_is_prevented() {
        for _ in 0..100 {
            let id = make_note_id();
            assert!(id.starts_with("note-"), "unexpected id prefix: {id}");
            assert_ne!(id, HUB_WINDOW_LABEL);
            assert!(is_valid_note_id(&id));
        }
        assert!(!is_valid_note_id(HUB_WINDOW_LABEL));
    }

    #[test]
    fn opacity_preset_accepts_valid_and_rejects_invalid() {
        let temp = TempDir::new();
        let path = temp.db_path();
        let (store, _outcome) = Store::load(path.clone());
        store.add_note(note("opac", "body"));

        for preset in ["solid", "translucent", "frosted"] {
            let updated = store
                .update_note(
                    "opac",
                    &UpdateNoteFields {
                        opacity_preset: Some(preset.to_string()),
                        ..UpdateNoteFields::default()
                    },
                )
                .unwrap();
            assert_eq!(updated.opacity_preset, preset);
        }

        let rejected = store.update_note(
            "opac",
            &UpdateNoteFields {
                opacity_preset: Some("glass".to_string()),
                ..UpdateNoteFields::default()
            },
        );
        assert!(rejected.is_none());

        store.flush_now().unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        let stored = db.notes.iter().find(|n| n.id == "opac").unwrap();
        assert_eq!(stored.opacity_preset, "frosted");
    }

    #[test]
    fn legacy_note_without_opacity_preset_defaults_to_solid() {
        let temp = TempDir::new();
        let path = temp.db_path();
        fs::write(
            &path,
            r#"{"schemaVersion":1,"notes":[{"id":"old-op","pages":[{"title":"T","content":"C"}],"currentPageIndex":0,"color":"white","x":10.0,"y":20.0,"width":300.0,"height":350.0,"isPinned":false}]}"#,
        )
        .unwrap();

        let outcome = load_db_from_disk(&path);
        assert!(outcome.safe_to_write);
        assert!(!outcome.needs_save);
        assert_eq!(outcome.db.notes[0].opacity_preset, "solid");

        // Invalid opacityPreset in file is repaired back to "solid".
        fs::write(
            &path,
            r#"{"schemaVersion":1,"notes":[{"id":"bad-op","pages":[{"title":"T","content":"C"}],"currentPageIndex":0,"color":"white","opacityPreset":"invalid","x":10.0,"y":20.0,"width":300.0,"height":350.0,"isPinned":false}]}"#,
        )
        .unwrap();
        let outcome = load_db_from_disk(&path);
        assert!(outcome.safe_to_write);
        assert!(outcome.needs_save);
        assert_eq!(outcome.db.notes[0].opacity_preset, "solid");
    }

    #[test]
    fn detach_page_splits_atomically_and_rejects_single_page() {
        let temp = TempDir::new();
        let path = temp.db_path();
        let (store, _outcome) = Store::load(path.clone());
        store.add_note(Note {
            id: "src-multi".to_string(),
            pages: vec![
                Page {
                    title: "第一页".to_string(),
                    content: "内容 1".to_string(),
                },
                Page {
                    title: "第二页".to_string(),
                    content: "内容 2".to_string(),
                },
                Page {
                    title: "第三页".to_string(),
                    content: "内容 3".to_string(),
                },
            ],
            current_page_index: 2,
            color: "blue".to_string(),
            opacity_preset: "translucent".to_string(),
            ..note("src-multi", "")
        });

        // Out-of-bounds index is rejected without mutation.
        assert!(store.detach_page("src-multi", 5, 100.0, 120.0).is_err());

        // Detaching the last page clamps current_page_index from 2 -> 1.
        let detached = store.detach_page("src-multi", 2, 130.0, 140.0).unwrap();
        assert_ne!(detached.id, "src-multi");
        assert_eq!(detached.color, "blue");
        assert_eq!(detached.opacity_preset, "translucent");
        assert_eq!(detached.pages.len(), 1);
        assert_eq!(detached.pages[0].title, "第三页");
        assert_eq!(detached.pages[0].content, "内容 3");
        assert_eq!(detached.x, 130.0);
        assert_eq!(detached.y, 140.0);

        let src = store.get_note("src-multi").unwrap();
        assert_eq!(src.pages.len(), 2);
        assert_eq!(src.current_page_index, 1);

        // Detach remaining second page -> now single page left.
        let second = store.detach_page("src-multi", 1, 160.0, 170.0).unwrap();
        assert_eq!(second.pages[0].title, "第二页");

        // Single-page note refuses detach.
        assert!(store.detach_page("src-multi", 0, 190.0, 200.0).is_err());

        // On-disk oracle.
        store.flush_now().unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        assert_eq!(db.notes.len(), 3);
        let stored_src = db.notes.iter().find(|n| n.id == "src-multi").unwrap();
        assert_eq!(stored_src.pages.len(), 1);
        assert_eq!(stored_src.pages[0].title, "第一页");
        assert_eq!(stored_src.current_page_index, 0);
    }

    #[test]
    fn dock_edge_updates_cleanly_and_clears_on_explicit_null() {
        let temp = TempDir::new();
        let path = temp.db_path();
        let (store, _outcome) = Store::load(path.clone());
        store.add_note(note("docked", "body"));

        let right = store
            .update_note(
                "docked",
                &UpdateNoteFields {
                    dock_edge: Some(Some("right".to_string())),
                    ..UpdateNoteFields::default()
                },
            )
            .unwrap();
        assert_eq!(right.dock_edge.as_deref(), Some("right"));

        // Omitting dock_edge preserves existing dock_edge.
        let kept = store
            .update_note(
                "docked",
                &UpdateNoteFields {
                    color: Some("blue".to_string()),
                    ..UpdateNoteFields::default()
                },
            )
            .unwrap();
        assert_eq!(kept.dock_edge.as_deref(), Some("right"));

        // Invalid dock_edge is rejected without mutation.
        assert!(store
            .update_note(
                "docked",
                &UpdateNoteFields {
                    dock_edge: Some(Some("top".to_string())),
                    ..UpdateNoteFields::default()
                },
            )
            .is_none());

        // Explicit JSON null clears dock_edge.
        let clear_fields: UpdateNoteFields =
            serde_json::from_str(r#"{"dockEdge":null}"#).unwrap();
        let cleared = store.update_note("docked", &clear_fields).unwrap();
        assert_eq!(cleared.dock_edge, None);

        store.flush_now().unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        assert_eq!(db.notes[0].dock_edge, None);
    }

    #[test]
    fn search_note_summaries_matches_beyond_4000_chars() {
        let long_prefix = "背景填充文本 ".repeat(800); // > 5600 chars
        assert!(long_prefix.chars().count() > HUB_SEARCH_CONTENT_MAX_CHARS);
        let target_content = format!("{long_prefix}DEEP_KEYWORD_AT_END 末尾校验");
        let notes = vec![
            Note {
                id: "long-note".to_string(),
                pages: vec![
                    Page {
                        title: "首页".to_string(),
                        content: "普通内容".to_string(),
                    },
                    Page {
                        title: "长页".to_string(),
                        content: target_content,
                    },
                ],
                ..note("long-note", "")
            },
            note("other-note", "不包含该关键词"),
        ];

        let hits = search_note_summaries(&notes, |_| true, "deep_keyword_at_end");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "long-note");
        assert!(hits[0].pages[1]
            .content_snippet
            .contains("DEEP_KEYWORD_AT_END"));
    }

    #[test]
    fn flush_and_freeze_blocks_mutations_until_unfrozen_and_reload_from_path_switches_file() {
        let temp = TempDir::new();
        let path_a = temp.0.join("dir_a").join("notes.json");
        let path_b = temp.0.join("dir_b").join("notes.json");
        fs::create_dir_all(path_a.parent().unwrap()).unwrap();
        fs::create_dir_all(path_b.parent().unwrap()).unwrap();

        let (store, _) = Store::load(path_a.clone());
        store.add_note(note("n1", "initial"));
        store.flush_and_freeze().unwrap();

        assert!(store.health().read_only);
        assert!(!store.add_note(note("n2", "blocked")));
        assert!(store
            .update_note(
                "n1",
                &UpdateNoteFields {
                    color: Some("blue".to_string()),
                    ..UpdateNoteFields::default()
                },
            )
            .is_none());
        assert_eq!(store.all_notes().len(), 1);

        store.unfreeze();
        assert!(!store.health().read_only);
        assert!(store
            .update_note(
                "n1",
                &UpdateNoteFields {
                    color: Some("blue".to_string()),
                    ..UpdateNoteFields::default()
                },
            )
            .is_some());

        // Switching path via reload_from_path updates target file cleanly.
        fs::write(
            &path_b,
            r#"{"schemaVersion":1,"notes":[{"id":"b1","pages":[{"title":"B","content":"from B"}],"currentPageIndex":0,"color":"green","x":10.0,"y":20.0,"width":300.0,"height":350.0,"isPinned":false}]}"#,
        )
        .unwrap();
        let outcome = store.reload_from_path(path_b.clone());
        assert!(outcome.safe_to_write);
        let notes = store.all_notes();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].id, "b1");
    }

    #[test]
    fn skin_accepts_valid_rejects_invalid_and_defaults_on_legacy() {
        let temp = TempDir::new();
        let path = temp.db_path();

        // 1. Legacy JSON without skin loads as "receipt" and does not mark needs_save.
        fs::write(
            &path,
            r#"{"schemaVersion":1,"notes":[{"id":"legacy-skin","pages":[{"title":"T","content":"C"}],"currentPageIndex":0,"color":"white","opacityPreset":"solid","x":10.0,"y":20.0,"width":300.0,"height":350.0,"isPinned":false}]}"#,
        )
        .unwrap();
        let outcome = load_db_from_disk(&path);
        assert!(outcome.safe_to_write);
        assert!(!outcome.needs_save);
        assert_eq!(outcome.db.notes[0].skin, "receipt");

        // 2. Valid skins persist to disk; invalid skin is rejected without mutating original value.
        let (store, _outcome) = Store::load(path.clone());
        for valid_skin in ["street", "luggage", "retro"] {
            let updated = store
                .update_note(
                    "legacy-skin",
                    &UpdateNoteFields {
                        skin: Some(valid_skin.to_string()),
                        ..UpdateNoteFields::default()
                    },
                )
                .unwrap();
            assert_eq!(updated.skin, valid_skin);
        }

        let rejected = store.update_note(
            "legacy-skin",
            &UpdateNoteFields {
                skin: Some("invalid-skin".to_string()),
                ..UpdateNoteFields::default()
            },
        );
        assert!(rejected.is_none());

        store.flush_now().unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        let db: Db = serde_json::from_str(&raw).unwrap();
        let stored = db.notes.iter().find(|n| n.id == "legacy-skin").unwrap();
        assert_eq!(stored.skin, "retro");

        // 3. Detached page inherits parent note's skin.
        store.add_note(Note {
            id: "parent-skin".to_string(),
            pages: vec![
                Page {
                    title: "p1".to_string(),
                    content: "c1".to_string(),
                },
                Page {
                    title: "p2".to_string(),
                    content: "c2".to_string(),
                },
            ],
            skin: "luggage".to_string(),
            ..note("parent-skin", "")
        });
        let detached = store.detach_page("parent-skin", 1, 80.0, 90.0).unwrap();
        assert_eq!(detached.skin, "luggage");
    }
}
