//! 个人的打卡与提醒：存在知识库里（见 [`hub`]），不分项目，每个项目的「待办 · 今天」显示同一份。
//! 这里只放类型常量，读写与校验在 [`hub`]。日期一律是本地日期 `YYYY-MM-DD`，可以直接比较大小。

#[cfg(feature = "mesh")]
pub mod hub;

pub const KINDS: [&str; 2] = ["打卡", "提醒"];

/// 本机今天的日期字符串 `YYYY-MM-DD`。
pub fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}
