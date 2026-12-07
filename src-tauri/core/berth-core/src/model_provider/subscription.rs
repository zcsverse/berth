//! 模型服务商订阅、配额重置周期、重置卡与防浪费预警引擎（纯逻辑，零网络请求）。
//!
//! 职责边界：
//! - 所有计算基于本地持久化的订阅元数据与内存已缓存的 `UsageState`，绝不发起外部 HTTP 请求；
//! - 绝不触碰任何代理/反代或账号切流逻辑；
//! - 解析元数据保留未识别字段（`extra`），向前/向后兼容。

use std::collections::BTreeMap;

use chrono::{Datelike, Duration, Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::usage::{UsageState, UsageStatus, UsageWindow};

/// 默认浪费预警阈值：剩余额度 >= 40%。
pub const DEFAULT_WASTE_REMAINING_PERCENT: i32 = 40;
/// 默认浪费预警窗口进度：周期已过 >= 75%。
pub const DEFAULT_WASTE_ELAPSED_RATIO: f64 = 0.75;
/// 5 小时以内短窗口的临界剩余时间：不足 60 分钟。
pub const SHORT_WINDOW_REMAINING_SECS: i64 = 60 * 60;
/// 默认提前提醒天数。
pub const DEFAULT_REMIND_DAYS: u32 = 3;

/// 订阅周期单位。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CycleUnit {
    Day,
    Week,
    Month,
    Year,
}

/// 账单周期定义（如每 1 个月、每 30 天、每 1 年）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BillingCycle {
    pub unit: CycleUnit,
    #[serde(default = "default_interval")]
    pub interval: u32,
}

fn default_interval() -> u32 {
    1
}

/// 订阅账单与续费元数据。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionBilling {
    /// `subscription`（周期订阅）| `quota_pack`（限期额度包）| `pay_as_you_go`（按量付费）
    #[serde(default = "default_billing_mode")]
    pub billing_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle: Option<BillingCycle>,
    /// 本地日期 `YYYY-MM-DD`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub auto_renew: bool,
    #[serde(default = "default_remind_days")]
    pub remind_days_before: u32,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

fn default_billing_mode() -> String {
    "subscription".to_string()
}

fn default_remind_days() -> u32 {
    DEFAULT_REMIND_DAYS
}

/// 手动配额重置周期（无自动 API 时的轻量兜底）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManualResetCycle {
    /// `hour` | `day` | `week` | `month`
    pub unit: String,
    #[serde(default = "default_interval")]
    pub interval: u32,
    /// `HH:MM`（每日/每周/每月锚点时间，缺省 `00:00`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_time: Option<String>,
    /// 每周几（1=周一..7=周日）或每月几号（1..31）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_day: Option<u32>,
}

/// 配额重置与预警开关配置。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaResetConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_cycle: Option<ManualResetCycle>,
    #[serde(default = "default_true")]
    pub waste_alert_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub low_balance_threshold: Option<f64>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for QuotaResetConfig {
    fn default() -> Self {
        Self {
            manual_cycle: None,
            waste_alert_enabled: true,
            low_balance_threshold: None,
            extra: BTreeMap::new(),
        }
    }
}

fn default_true() -> bool {
    true
}

/// 重置卡库存条目。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResetCard {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub remaining: u32,
    /// 过期日期 `YYYY-MM-DD`；None 表示永久有效。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default = "default_remind_days")]
    pub remind_days_before: u32,
    /// 上次手动核销时间（RFC3339）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// 挂接在单个目标（`provider:<id>` 或 `login:<agent_type>`）上的完整订阅与配额元数据。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSubscriptionPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription: Option<SubscriptionBilling>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_reset: Option<QuotaResetConfig>,
    #[serde(default)]
    pub reset_cards: Vec<ResetCard>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl ProviderSubscriptionPayload {
    pub fn is_empty(&self) -> bool {
        self.subscription.is_none()
            && self.quota_reset.is_none()
            && self.reset_cards.is_empty()
            && self.extra.is_empty()
    }
}

/// 全局提醒与免打扰偏好。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAlertPrefs {
    #[serde(default = "default_true")]
    pub os_notifications_enabled: bool,
    #[serde(default)]
    pub dnd_enabled: bool,
    /// `HH:MM`
    #[serde(default = "default_dnd_start")]
    pub dnd_start: String,
    /// `HH:MM`
    #[serde(default = "default_dnd_end")]
    pub dnd_end: String,
}

fn default_dnd_start() -> String {
    "23:00".to_string()
}

fn default_dnd_end() -> String {
    "08:00".to_string()
}

impl Default for ProviderAlertPrefs {
    fn default() -> Self {
        Self {
            os_notifications_enabled: true,
            dnd_enabled: false,
            dnd_start: default_dnd_start(),
            dnd_end: default_dnd_end(),
        }
    }
}

/// 预警严重级别（按数值越大越严重排序）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum AlertSeverity {
    Info,
    Warning,
    Critical,
}

/// 预警事件类型。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    Expired,
    ExpiringSoon,
    ResetCardExpired,
    ResetCardExpiring,
    LowBalance,
    WasteRisk,
}

/// 单条计算出的预警（用于应用内展示与桌面通知去重）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAlert {
    pub target_key: String,
    pub display_name: String,
    pub kind: AlertKind,
    pub severity: AlertSeverity,
    /// 稳定的周期去重键，同一周期内只发送一次桌面通知。
    pub dedupe_key: String,
    /// 距离到期/过期的剩余天数（负数表示已过期天数）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days_remaining: Option<i64>,
    /// 自动续费标记（仅到期类预警有效）。
    #[serde(default)]
    pub auto_renew: bool,
    /// 重置卡标签与余量（仅重置卡预警有效）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_remaining: Option<u32>,
    /// 剩余百分比（仅浪费预警有效）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_percent: Option<i32>,
    /// 距离重置的剩余秒数（仅浪费预警有效）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_in_secs: Option<i64>,
    /// 余额与单位（仅低余额预警有效）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance_remaining: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance_unit: Option<String>,
}

/// 解析 `YYYY-MM-DD`。
pub fn parse_ymd(raw: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d").ok()
}

/// 计算当月天数（精准处理闰年）。
fn days_in_month(year: i32, month: u32) -> u32 {
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let first_next = NaiveDate::from_ymd_opt(next_year, next_month, 1).expect("valid first day");
    let last_cur = first_next - Duration::days(1);
    last_cur.day()
}

/// 按续费周期精准顺延日期（如 1/31 + 1 month → 2/28，闰年 1/31 + 1 month → 2/29）。
pub fn advance_date(raw_ymd: &str, cycle: &BillingCycle) -> Option<String> {
    let date = parse_ymd(raw_ymd)?;
    let step = cycle.interval.max(1);
    let next = match cycle.unit {
        CycleUnit::Day => date + Duration::days(i64::from(step)),
        CycleUnit::Week => date + Duration::weeks(i64::from(step)),
        CycleUnit::Month => {
            let total_months = date.year() * 12 + (date.month() as i32 - 1) + step as i32;
            let next_year = total_months.div_euclid(12);
            let next_month = (total_months.rem_euclid(12) + 1) as u32;
            let day = date.day().min(days_in_month(next_year, next_month));
            NaiveDate::from_ymd_opt(next_year, next_month, day)?
        }
        CycleUnit::Year => {
            let next_year = date.year() + step as i32;
            let day = date.day().min(days_in_month(next_year, date.month()));
            NaiveDate::from_ymd_opt(next_year, date.month(), day)?
        }
    };
    Some(next.format("%Y-%m-%d").to_string())
}

/// 解析 `HH:MM` 为从 00:00 起的分钟数。
fn parse_hhmm_minutes(raw: &str) -> Option<u32> {
    let mut parts = raw.trim().split(':');
    let h: u32 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    if h >= 24 || m >= 60 {
        return None;
    }
    Some(h * 60 + m)
}

/// 判断给定本地时间是否处于免打扰时段（支持跨午夜，如 `23:00–08:00`）。
pub fn is_in_dnd(now_local: NaiveDateTime, prefs: &ProviderAlertPrefs) -> bool {
    if !prefs.dnd_enabled {
        return false;
    }
    let Some(start) = parse_hhmm_minutes(&prefs.dnd_start) else {
        return false;
    };
    let Some(end) = parse_hhmm_minutes(&prefs.dnd_end) else {
        return false;
    };
    let cur = now_local.hour() * 60 + now_local.minute();
    if start == end {
        return false;
    }
    if start < end {
        cur >= start && cur < end
    } else {
        cur >= start || cur < end
    }
}

/// 将 `resets_at`（支持秒或毫秒时间戳）归一为 Unix 秒。
fn normalize_unix_secs(raw: i64) -> i64 {
    if raw > 1_000_000_000_000 {
        raw / 1000
    } else {
        raw
    }
}

/// 判断单个 `UsageWindow` 是否触发防浪费预警，返回 `(剩余百分比, 距重置秒数, 窗口重置时间戳秒)`。
fn check_window_waste(window: &UsageWindow, now_unix_secs: i64) -> Option<(i32, i64, i64)> {
    let used_pct = window.used_percent?;
    let remaining_pct = (100 - used_pct).clamp(0, 100);
    if remaining_pct < DEFAULT_WASTE_REMAINING_PERCENT {
        return None;
    }
    let resets_at_secs = normalize_unix_secs(window.resets_at?);
    let remaining_secs = resets_at_secs - now_unix_secs;
    if remaining_secs <= 0 {
        return None;
    }
    let window_secs = window
        .window_minutes
        .map(|m| i64::from(m) * 60)
        .filter(|s| *s > 0);

    let triggered = match window_secs {
        // 5 小时及以内短窗口：剩不到 1 小时或已过 >= 75%
        Some(total) if total <= 5 * 3600 => {
            remaining_secs <= SHORT_WINDOW_REMAINING_SECS
                || (total - remaining_secs) as f64 / total as f64 >= DEFAULT_WASTE_ELAPSED_RATIO
        }
        Some(total) => {
            (total - remaining_secs) as f64 / total as f64 >= DEFAULT_WASTE_ELAPSED_RATIO
                || remaining_secs <= 24 * 3600
        }
        // 未声明窗口总时长时，按距离重置不足 24 小时判定
        None => remaining_secs <= 24 * 3600,
    };

    if triggered {
        Some((remaining_pct, remaining_secs, resets_at_secs))
    } else {
        None
    }
}

/// 计算单条资产的所有当前预警（纯函数，不访问网络或数据库）。
pub fn evaluate_alerts(
    target_key: &str,
    display_name: &str,
    payload: &ProviderSubscriptionPayload,
    usage_state: Option<&UsageState>,
    now_local: NaiveDateTime,
    now_unix_secs: i64,
) -> Vec<ProviderAlert> {
    let mut alerts = Vec::new();
    let today = now_local.date();

    // 1. 订阅到期 / 续费提醒
    if let Some(sub) = payload.subscription.as_ref() {
        if let Some(expires_str) = sub.expires_at.as_deref().filter(|s| !s.trim().is_empty()) {
            if let Some(expires_date) = parse_ymd(expires_str) {
                let days = (expires_date - today).num_days();
                if days < 0 {
                    alerts.push(ProviderAlert {
                        target_key: target_key.to_string(),
                        display_name: display_name.to_string(),
                        kind: AlertKind::Expired,
                        severity: AlertSeverity::Critical,
                        dedupe_key: format!("{target_key}:expired:{expires_str}"),
                        days_remaining: Some(days),
                        auto_renew: sub.auto_renew,
                        card_label: None,
                        card_remaining: None,
                        remaining_percent: None,
                        reset_in_secs: None,
                        balance_remaining: None,
                        balance_unit: None,
                    });
                } else if days <= i64::from(sub.remind_days_before) {
                    let bucket = if days == 0 {
                        "today".to_string()
                    } else {
                        format!("before{}", sub.remind_days_before)
                    };
                    alerts.push(ProviderAlert {
                        target_key: target_key.to_string(),
                        display_name: display_name.to_string(),
                        kind: AlertKind::ExpiringSoon,
                        severity: if days == 0 {
                            AlertSeverity::Critical
                        } else {
                            AlertSeverity::Warning
                        },
                        dedupe_key: format!("{target_key}:expiring:{expires_str}:{bucket}"),
                        days_remaining: Some(days),
                        auto_renew: sub.auto_renew,
                        card_label: None,
                        card_remaining: None,
                        remaining_percent: None,
                        reset_in_secs: None,
                        balance_remaining: None,
                        balance_unit: None,
                    });
                }
            }
        }
    }

    // 2. 重置卡到期预警（仅针对剩余张数 > 0 的卡片）
    for card in &payload.reset_cards {
        if card.remaining == 0 {
            continue;
        }
        let Some(expires_str) = card.expires_at.as_deref().filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let Some(expires_date) = parse_ymd(expires_str) else {
            continue;
        };
        let days = (expires_date - today).num_days();
        let label = if card.label.trim().is_empty() {
            "Reset Card".to_string()
        } else {
            card.label.trim().to_string()
        };
        if days < 0 {
            alerts.push(ProviderAlert {
                target_key: target_key.to_string(),
                display_name: display_name.to_string(),
                kind: AlertKind::ResetCardExpired,
                severity: AlertSeverity::Critical,
                dedupe_key: format!("{target_key}:card:{}:expired:{expires_str}", card.id),
                days_remaining: Some(days),
                auto_renew: false,
                card_label: Some(label),
                card_remaining: Some(card.remaining),
                remaining_percent: None,
                reset_in_secs: None,
                balance_remaining: None,
                balance_unit: None,
            });
        } else if days <= i64::from(card.remind_days_before) {
            let bucket = if days == 0 {
                "today".to_string()
            } else {
                format!("before{}", card.remind_days_before)
            };
            alerts.push(ProviderAlert {
                target_key: target_key.to_string(),
                display_name: display_name.to_string(),
                kind: AlertKind::ResetCardExpiring,
                severity: if days == 0 {
                    AlertSeverity::Critical
                } else {
                    AlertSeverity::Warning
                },
                dedupe_key: format!(
                    "{target_key}:card:{}:expiring:{expires_str}:{bucket}",
                    card.id
                ),
                days_remaining: Some(days),
                auto_renew: false,
                card_label: Some(label),
                card_remaining: Some(card.remaining),
                remaining_percent: None,
                reset_in_secs: None,
                balance_remaining: None,
                balance_unit: None,
            });
        }
    }

    // 3. 基于已有缓存用量/余额的浪费预警与低余额预警
    if let Some(usage) = usage_state {
        if usage.status == UsageStatus::Ready {
            let quota_cfg = payload.quota_reset.as_ref();
            let waste_enabled = quota_cfg.map(|q| q.waste_alert_enabled).unwrap_or(true);

            // 按量低余额预警
            if let Some(threshold) = quota_cfg.and_then(|q| q.low_balance_threshold) {
                if let Some(win) = usage
                    .windows
                    .iter()
                    .find(|w| w.remaining.is_some_and(|rem| rem <= threshold))
                {
                    if let Some(rem) = win.remaining {
                        // 按当天日期去重，避免每次轮询重复弹窗
                        let day_key = today.format("%Y-%m-%d");
                        alerts.push(ProviderAlert {
                            target_key: target_key.to_string(),
                            display_name: display_name.to_string(),
                            kind: AlertKind::LowBalance,
                            severity: AlertSeverity::Warning,
                            dedupe_key: format!("{target_key}:low_balance:{day_key}"),
                            days_remaining: None,
                            auto_renew: false,
                            card_label: None,
                            card_remaining: None,
                            remaining_percent: None,
                            reset_in_secs: None,
                            balance_remaining: Some(rem),
                            balance_unit: win.unit.clone(),
                        });
                    }
                }
            }

            // 防额度浪费预警：选出最紧迫（距离重置最近）的一条触发
            if waste_enabled {
                let mut best: Option<(&UsageWindow, i32, i64, i64)> = None;
                for win in &usage.windows {
                    if let Some((rem_pct, rem_secs, resets_at)) =
                        check_window_waste(win, now_unix_secs)
                    {
                        if best.is_none_or(|(_, _, best_secs, _)| rem_secs < best_secs) {
                            best = Some((win, rem_pct, rem_secs, resets_at));
                        }
                    }
                }
                if let Some((win, rem_pct, rem_secs, resets_at)) = best {
                    alerts.push(ProviderAlert {
                        target_key: target_key.to_string(),
                        display_name: display_name.to_string(),
                        kind: AlertKind::WasteRisk,
                        severity: AlertSeverity::Info,
                        dedupe_key: format!("{target_key}:waste:{}:{resets_at}", win.id),
                        days_remaining: None,
                        auto_renew: false,
                        card_label: None,
                        card_remaining: None,
                        remaining_percent: Some(rem_pct),
                        reset_in_secs: Some(rem_secs),
                        balance_remaining: None,
                        balance_unit: None,
                    });
                }
            }
        }
    }

    alerts
}

/// 取当前本地时间（`NaiveDateTime` 与 Unix 秒）。
pub fn now_local_pair() -> (NaiveDateTime, i64) {
    let now = Local::now();
    (now.naive_local(), now.timestamp())
}

/// 便捷构造桌面通知文案（纯文本，简洁明确）。
pub fn format_alert_notification(alert: &ProviderAlert) -> (String, String) {
    match alert.kind {
        AlertKind::Expired => (
            format!("{} 已过期", alert.display_name),
            format!(
                "订阅已过期 {} 天，请检查续费状态。",
                alert.days_remaining.unwrap_or(0).abs()
            ),
        ),
        AlertKind::ExpiringSoon => {
            let days = alert.days_remaining.unwrap_or(0);
            let action = if alert.auto_renew {
                "即将自动续费"
            } else {
                "即将到期"
            };
            let timing = if days == 0 {
                "今天".to_string()
            } else {
                format!("{days} 天后")
            };
            (
                format!("{} {action}", alert.display_name),
                format!("将于{timing}到达周期节点。"),
            )
        }
        AlertKind::ResetCardExpired => (
            format!("{} 重置卡已过期", alert.display_name),
            format!(
                "{} 还有 {} 张未用，已过期。",
                alert.card_label.as_deref().unwrap_or("重置卡"),
                alert.card_remaining.unwrap_or(0)
            ),
        ),
        AlertKind::ResetCardExpiring => {
            let days = alert.days_remaining.unwrap_or(0);
            let timing = if days == 0 {
                "今天".to_string()
            } else {
                format!("{days} 天后")
            };
            (
                format!("{} 重置卡即将过期", alert.display_name),
                format!(
                    "{} 剩余 {} 张，将于{timing}过期。",
                    alert.card_label.as_deref().unwrap_or("重置卡"),
                    alert.card_remaining.unwrap_or(0)
                ),
            )
        }
        AlertKind::LowBalance => (
            format!("{} 余额不足", alert.display_name),
            format!(
                "当前剩余 {:.2}{}。",
                alert.balance_remaining.unwrap_or(0.0),
                alert
                    .balance_unit
                    .as_deref()
                    .map(|u| format!(" {u}"))
                    .unwrap_or_default()
            ),
        ),
        AlertKind::WasteRisk => {
            let rem_mins = (alert.reset_in_secs.unwrap_or(0) / 60).max(1);
            let timing = if rem_mins >= 60 {
                format!("{} 小时", rem_mins / 60)
            } else {
                format!("{rem_mins} 分钟")
            };
            (
                format!("{} 额度即将重置", alert.display_name),
                format!(
                    "约 {timing} 后重置，当前仍剩 {}% 额度，可优先使用。",
                    alert.remaining_percent.unwrap_or(0)
                ),
            )
        }
    }
}

/// 工具函数：本地 NaiveDateTime 转 Unix 秒（测试与手工周期计算共用）。
#[allow(dead_code)]
pub fn local_naive_to_unix(dt: NaiveDateTime) -> i64 {
    Local
        .from_local_datetime(&dt)
        .earliest()
        .map(|d| d.timestamp())
        .unwrap_or_else(|| dt.and_utc().timestamp())
}

#[allow(dead_code)]
fn parse_anchor_time(raw: Option<&str>) -> NaiveTime {
    raw.and_then(|s| NaiveTime::parse_from_str(s.trim(), "%H:%M").ok())
        .unwrap_or_else(|| NaiveTime::from_hms_opt(0, 0, 0).expect("midnight"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dt(y: i32, m: u32, d: u32, h: u32, min: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(y, m, d)
            .unwrap()
            .and_hms_opt(h, min, 0)
            .unwrap()
    }

    #[test]
    fn advance_date_handles_month_end_and_leap_year() {
        let monthly = BillingCycle {
            unit: CycleUnit::Month,
            interval: 1,
        };
        assert_eq!(
            advance_date("2026-01-31", &monthly).as_deref(),
            Some("2026-02-28")
        );
        assert_eq!(
            advance_date("2024-01-31", &monthly).as_deref(),
            Some("2024-02-29")
        );
        assert_eq!(
            advance_date("2026-12-15", &monthly).as_deref(),
            Some("2027-01-15")
        );

        let yearly = BillingCycle {
            unit: CycleUnit::Year,
            interval: 1,
        };
        assert_eq!(
            advance_date("2024-02-29", &yearly).as_deref(),
            Some("2025-02-28")
        );

        let custom_days = BillingCycle {
            unit: CycleUnit::Day,
            interval: 30,
        };
        assert_eq!(
            advance_date("2026-12-01", &custom_days).as_deref(),
            Some("2026-12-31")
        );
    }

    #[test]
    fn dnd_handles_overnight_and_daytime_ranges() {
        let overnight = ProviderAlertPrefs {
            os_notifications_enabled: true,
            dnd_enabled: true,
            dnd_start: "23:00".into(),
            dnd_end: "08:00".into(),
        };
        assert!(is_in_dnd(dt(2026, 12, 7, 23, 30), &overnight));
        assert!(is_in_dnd(dt(2026, 12, 7, 3, 0), &overnight));
        assert!(!is_in_dnd(dt(2026, 12, 7, 8, 0), &overnight));
        assert!(!is_in_dnd(dt(2026, 12, 7, 15, 0), &overnight));

        let daytime = ProviderAlertPrefs {
            os_notifications_enabled: true,
            dnd_enabled: true,
            dnd_start: "12:00".into(),
            dnd_end: "14:00".into(),
        };
        assert!(is_in_dnd(dt(2026, 12, 7, 13, 0), &daytime));
        assert!(!is_in_dnd(dt(2026, 12, 7, 14, 0), &daytime));
    }

    #[test]
    fn evaluate_alerts_detects_expiry_reset_card_and_waste() {
        let now = dt(2026, 12, 28, 10, 0);
        let now_ts = 1_798_452_000_i64;
        let payload = ProviderSubscriptionPayload {
            subscription: Some(SubscriptionBilling {
                billing_mode: "subscription".into(),
                price: Some(20.0),
                currency: Some("USD".into()),
                cycle: Some(BillingCycle {
                    unit: CycleUnit::Month,
                    interval: 1,
                }),
                expires_at: Some("2026-12-30".into()),
                auto_renew: true,
                remind_days_before: 3,
                extra: BTreeMap::new(),
            }),
            quota_reset: Some(QuotaResetConfig {
                manual_cycle: None,
                waste_alert_enabled: true,
                low_balance_threshold: Some(5.0),
                extra: BTreeMap::new(),
            }),
            reset_cards: vec![
                ResetCard {
                    id: "c1".into(),
                    label: "月度重置卡".into(),
                    remaining: 2,
                    expires_at: Some("2026-12-29".into()),
                    remind_days_before: 3,
                    last_used_at: None,
                    extra: BTreeMap::new(),
                },
                ResetCard {
                    id: "c2".into(),
                    label: "已用完的卡".into(),
                    remaining: 0,
                    expires_at: Some("2026-12-20".into()),
                    remind_days_before: 3,
                    last_used_at: None,
                    extra: BTreeMap::new(),
                },
            ],
            extra: BTreeMap::new(),
        };

        let mut usage = UsageState::new("provider:1", UsageStatus::Ready);
        usage.windows.push(UsageWindow {
            id: "5h".into(),
            label: "5h".into(),
            used_percent: Some(30), // 剩余 70%
            used: None,
            remaining: Some(3.5), // 触发低余额 <= 5.0
            unit: Some("USD".into()),
            window_minutes: Some(300),
            resets_at: Some(now_ts + 40 * 60), // 40 分钟后重置
        });

        let alerts = evaluate_alerts("provider:1", "Relay", &payload, Some(&usage), now, now_ts);
        assert!(alerts.iter().any(|a| a.kind == AlertKind::ExpiringSoon));
        assert!(alerts
            .iter()
            .any(|a| a.kind == AlertKind::ResetCardExpiring && a.card_remaining == Some(2)));
        // 余量为 0 的卡不预警
        assert!(!alerts
            .iter()
            .any(|a| a.kind == AlertKind::ResetCardExpired));
        assert!(alerts.iter().any(|a| a.kind == AlertKind::LowBalance));
        assert!(alerts
            .iter()
            .any(|a| a.kind == AlertKind::WasteRisk && a.remaining_percent == Some(70)));
    }

    #[test]
    fn waste_alert_can_be_disabled_per_entry() {
        let now = dt(2026, 12, 28, 10, 0);
        let now_ts = 1_798_452_000_i64;
        let payload = ProviderSubscriptionPayload {
            subscription: None,
            quota_reset: Some(QuotaResetConfig {
                manual_cycle: None,
                waste_alert_enabled: false,
                low_balance_threshold: None,
                extra: BTreeMap::new(),
            }),
            reset_cards: vec![],
            extra: BTreeMap::new(),
        };
        let mut usage = UsageState::new("provider:2", UsageStatus::Ready);
        usage.windows.push(UsageWindow {
            id: "5h".into(),
            label: "5h".into(),
            used_percent: Some(10),
            used: None,
            remaining: None,
            unit: None,
            window_minutes: Some(300),
            resets_at: Some(now_ts + 15 * 60),
        });
        let alerts = evaluate_alerts("provider:2", "Backup", &payload, Some(&usage), now, now_ts);
        assert!(alerts.is_empty());
    }
}
