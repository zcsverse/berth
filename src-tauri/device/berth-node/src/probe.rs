//! 节点探针运行时：周期流量持久化累计、配置与 24h 历史落盘、纯 Rust 异步 TCPing 探测。
//!
//! 本模块供 `berth-cli`（远端节点与 `berth serve` 常驻守护）与 `berth-core`（本机进程内）共用，
//! 不启动任何外部探针进程。

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio::task::AbortHandle;

/// 卡片轮询快照每个目标返回的最近样本数（保持轻量）。
pub const DEFAULT_HISTORY_LEN: usize = 30;
/// 单目标内存中保留的 24 小时最大样本数（约每分钟 1 点）。
pub const MAX_HISTORY_LEN: usize = 1_440;
/// 历史样本最大保留时间窗（24 小时，单位毫秒）。
pub const MAX_HISTORY_WINDOW_MS: u64 = 24 * 3_600 * 1_000;
/// 探测间隔下限（秒），防止配置过小滥用目标服务器。
pub const MIN_INTERVAL_SECS: u64 = 10;
/// 默认探测间隔（秒）。
pub const DEFAULT_INTERVAL_SECS: u64 = 60;
/// 默认 TCPing 握手超时。
pub const DEFAULT_TCP_TIMEOUT: Duration = Duration::from_secs(3);
/// 历史文件落盘节流间隔（避免高频刷盘）。
const HISTORY_FLUSH_INTERVAL: Duration = Duration::from_secs(60);
/// 后台定时流量记账周期。
const TRAFFIC_TICK_INTERVAL: Duration = Duration::from_secs(60);

fn default_reset_day() -> u8 {
    1
}

fn default_port() -> u16 {
    443
}

fn default_interval_secs() -> u64 {
    DEFAULT_INTERVAL_SECS
}

/// 周期流量统计口径。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrafficMode {
    /// 双向求和（`rx + tx`）。
    #[default]
    Both,
    /// 仅统计出站（`tx`）。
    Tx,
    /// 仅统计入站（`rx`）。
    Rx,
    /// 取单向最大值（`max(rx, tx)`）。
    Max,
}

impl TrafficMode {
    /// 按口径计算周期已用字节数。
    pub fn used(self, rx: u64, tx: u64) -> u64 {
        match self {
            TrafficMode::Both => rx.saturating_add(tx),
            TrafficMode::Tx => tx,
            TrafficMode::Rx => rx,
            TrafficMode::Max => rx.max(tx),
        }
    }
}

/// 周期流量配额配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficQuotaConfig {
    /// 周期流量上限（字节）。
    pub limit_bytes: u64,
    /// 每月重置日（`1..=28`）。
    #[serde(default = "default_reset_day")]
    pub reset_day: u8,
    /// 统计口径。
    #[serde(default)]
    pub mode: TrafficMode,
}

impl TrafficQuotaConfig {
    /// 返回规范化后的配置（`reset_day` 钳位在 `1..=28`）。
    pub fn normalized(&self) -> Self {
        Self {
            limit_bytes: self.limit_bytes,
            reset_day: self.reset_day.clamp(1, 28),
            mode: self.mode,
        }
    }
}

/// 单个 TCPing 探测目标配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeMonitorTarget {
    /// 目标唯一标识。
    pub id: String,
    /// 展示名称（如「电信」「联通」「移动」）。
    pub name: String,
    /// 目标域名或 IP。
    pub host: String,
    /// TCP 端口（默认 443）。
    #[serde(default = "default_port")]
    pub port: u16,
    /// 探测间隔（秒），默认 60，下限 10。
    #[serde(default = "default_interval_secs")]
    pub interval_secs: u64,
}

impl ProbeMonitorTarget {
    /// 返回规范化后的目标配置（间隔不低于 [`MIN_INTERVAL_SECS`]，端口为 0 时回落 443）。
    pub fn normalized(&self) -> Self {
        Self {
            id: self.id.trim().to_owned(),
            name: self.name.trim().to_owned(),
            host: self.host.trim().to_owned(),
            port: if self.port == 0 {
                default_port()
            } else {
                self.port
            },
            interval_secs: self.interval_secs.max(MIN_INTERVAL_SECS),
        }
    }

    fn probe_key(&self) -> (&str, u16, u64) {
        (&self.host, self.port, self.interval_secs)
    }
}

/// 下发给节点运行的探针配置。
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeRuntimeConfig {
    /// 月流量配额配置。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub traffic: Option<TrafficQuotaConfig>,
    /// 网络延迟探测目标列表。
    #[serde(default)]
    pub monitors: Vec<ProbeMonitorTarget>,
}

impl ProbeRuntimeConfig {
    /// 返回规范化后的运行配置。
    pub fn normalized(&self) -> Self {
        let traffic = self
            .traffic
            .as_ref()
            .filter(|t| t.limit_bytes > 0)
            .map(TrafficQuotaConfig::normalized);
        let monitors = self
            .monitors
            .iter()
            .map(ProbeMonitorTarget::normalized)
            .filter(|m| !m.id.is_empty() && !m.host.is_empty())
            .collect();
        Self { traffic, monitors }
    }
}

/// 周期流量统计快照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficCycleSnapshot {
    /// 当前账单周期起始日期（`YYYY-MM-DD`，UTC）。
    pub cycle_start: String,
    /// 本周期累计入站字节。
    pub cycle_rx: u64,
    /// 本周期累计出站字节。
    pub cycle_tx: u64,
    /// 按统计口径计算的周期已用字节。
    pub used_bytes: u64,
    /// 周期流量上限（字节）。
    pub limit_bytes: u64,
    /// 剩余流量（字节，下限 0）。
    pub remaining_bytes: u64,
    /// 距离下次重置的天数（至少 1 天）。
    pub days_until_reset: u32,
    /// 每月重置日（`1..=28`）。
    pub reset_day: u8,
    /// 生效的统计口径。
    pub mode: TrafficMode,
}

/// 单次 TCPing 探测样本。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSample {
    /// 探测时刻（Unix 毫秒）。
    pub at: u64,
    /// 握手耗时（毫秒）；超时或失败为 `None`。
    pub rtt_ms: Option<u32>,
}

/// 单个探测目标的轻量历史快照（卡片轮询用，最多 [`DEFAULT_HISTORY_LEN`] 个点）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorProbeSnapshot {
    /// 目标唯一标识。
    pub id: String,
    /// 展示名称。
    pub name: String,
    /// 目标域名或 IP。
    pub host: String,
    /// TCP 端口。
    pub port: u16,
    /// 最新一次探测延迟（毫秒）；最新失败或无样本时为 `None`。
    pub latest_rtt_ms: Option<u32>,
    /// 近期样本丢包率（`0.0..=100.0`）。
    pub loss_percent: f32,
    /// 近期环形历史样本（按时间升序，最多 [`DEFAULT_HISTORY_LEN`] 个）。
    pub samples: Vec<ProbeSample>,
}

/// 节点探针轻量综合快照。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSnapshot {
    /// 快照采集时刻（Unix 毫秒）。
    pub at: u64,
    /// 周期流量快照（配置了流量配额时返回）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub traffic: Option<TrafficCycleSnapshot>,
    /// 各探测目标的轻量历史快照。
    #[serde(default)]
    pub monitors: Vec<MonitorProbeSnapshot>,
}

/// 单个探测目标的 24h 完整历史与统计摘要。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorHistorySnapshot {
    /// 目标唯一标识。
    pub id: String,
    /// 展示名称。
    pub name: String,
    /// 目标域名或 IP。
    pub host: String,
    /// TCP 端口。
    pub port: u16,
    /// 时间窗内成功样本的平均延迟（毫秒）；全部失败或无样本时为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_rtt_ms: Option<f32>,
    /// 时间窗内成功样本的最小延迟（毫秒）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_rtt_ms: Option<u32>,
    /// 时间窗内成功样本的最大延迟（毫秒）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_rtt_ms: Option<u32>,
    /// 时间窗内丢包率（`0.0..=100.0`）。
    pub loss_percent: f32,
    /// 时间窗内总样本数。
    pub sample_count: usize,
    /// 时间窗内完整样本序列（按时间升序，最多 [`MAX_HISTORY_LEN`] 个）。
    pub samples: Vec<ProbeSample>,
}

/// 节点探针长周期（默认 24h）历史快照。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeHistorySnapshot {
    /// 快照采集时刻（Unix 毫秒）。
    pub at: u64,
    /// 查询时间窗（小时，`1..=24`）。
    pub hours: u16,
    /// 各探测目标的完整历史与统计。
    #[serde(default)]
    pub monitors: Vec<MonitorHistorySnapshot>,
}

/// 周期流量持久化账本状态。
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficLedger {
    /// 当前账单周期起始日期（`YYYY-MM-DD`，UTC）。
    pub cycle_start: String,
    /// 上一次采样观测到的网卡累计入站字节。
    pub last_rx: u64,
    /// 上一次采样观测到的网卡累计出站字节。
    pub last_tx: u64,
    /// 上一次采样时刻（Unix 秒）；旧版账本没有，为 0。
    #[serde(default)]
    pub last_at: i64,
    /// 本周期累计入站字节。
    pub cycle_rx: u64,
    /// 本周期累计出站字节。
    pub cycle_tx: u64,
    /// 是否已完成首次基线初始化。
    pub initialized: bool,
}

impl TrafficLedger {
    /// 从磁盘加载账本；文件不存在或解析失败返回默认空账本。
    pub fn load(path: &Path) -> Self {
        std::fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    /// 将账本持久化到磁盘（优先原子重命名，避免写入中断损坏）。
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        atomic_write_json(path, self)
    }

    /// 喂入一次网卡累计收发采样，推进账单周期并返回当前流量快照。`booted_at` 是本次开机时刻（Unix 秒）。
    pub fn record(
        &mut self,
        rx: u64,
        tx: u64,
        now_unix_secs: i64,
        booted_at: i64,
        config: &TrafficQuotaConfig,
    ) -> TrafficCycleSnapshot {
        let cfg = config.normalized();
        let (cycle_start, days_until_reset) = cycle_bounds(now_unix_secs, cfg.reset_day);

        if !self.initialized || self.cycle_start != cycle_start {
            self.cycle_start = cycle_start.clone();
            self.last_rx = rx;
            self.last_tx = tx;
            self.cycle_rx = 0;
            self.cycle_tx = 0;
            self.initialized = true;
        } else {
            // 只有上次采样之后开过机，计数器才是从零重来；其余变小（网卡被移除等）只重设基线，
            // 否则会把整机累计值重复加进本周期。旧账本没有采样时刻，沿用「变小即重启」。
            let rebooted = if self.last_at > 0 {
                booted_at > self.last_at
            } else {
                rx < self.last_rx || tx < self.last_tx
            };
            let delta = |now: u64, last: u64| if rebooted { now } else { now.saturating_sub(last) };
            let delta_rx = delta(rx, self.last_rx);
            let delta_tx = delta(tx, self.last_tx);
            self.cycle_rx = self.cycle_rx.saturating_add(delta_rx);
            self.cycle_tx = self.cycle_tx.saturating_add(delta_tx);
            self.last_rx = rx;
            self.last_tx = tx;
        }
        self.last_at = now_unix_secs;

        self.to_snapshot(&cfg, days_until_reset)
    }

    /// 本周期用量大过开机以来的累计值。
    fn inflated(&self) -> bool {
        self.cycle_rx > self.last_rx || self.cycle_tx > self.last_tx
    }

    /// 仅按当前账本状态计算快照（不修改采样计数）。
    pub fn snapshot(
        &self,
        now_unix_secs: i64,
        config: &TrafficQuotaConfig,
    ) -> TrafficCycleSnapshot {
        let cfg = config.normalized();
        let (cycle_start, days_until_reset) = cycle_bounds(now_unix_secs, cfg.reset_day);
        if !self.initialized || self.cycle_start != cycle_start {
            return TrafficCycleSnapshot {
                cycle_start,
                cycle_rx: 0,
                cycle_tx: 0,
                used_bytes: 0,
                limit_bytes: cfg.limit_bytes,
                remaining_bytes: cfg.limit_bytes,
                days_until_reset,
                reset_day: cfg.reset_day,
                mode: cfg.mode,
            };
        }
        self.to_snapshot(&cfg, days_until_reset)
    }

    fn to_snapshot(&self, cfg: &TrafficQuotaConfig, days_until_reset: u32) -> TrafficCycleSnapshot {
        let used_bytes = cfg.mode.used(self.cycle_rx, self.cycle_tx);
        TrafficCycleSnapshot {
            cycle_start: self.cycle_start.clone(),
            cycle_rx: self.cycle_rx,
            cycle_tx: self.cycle_tx,
            used_bytes,
            limit_bytes: cfg.limit_bytes,
            remaining_bytes: cfg.limit_bytes.saturating_sub(used_bytes),
            days_until_reset,
            reset_day: cfg.reset_day,
            mode: cfg.mode,
        }
    }
}

/// 单个探测目标的定长环形历史缓冲区（默认保留 24h / 最多 1440 点）。
#[derive(Debug, Clone)]
pub struct MonitorRing {
    capacity: usize,
    samples: VecDeque<ProbeSample>,
}

impl MonitorRing {
    /// 创建指定容量的环形历史（容量至少为 1）。
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            capacity: cap,
            samples: VecDeque::with_capacity(cap.min(256)),
        }
    }

    /// 从已有样本恢复并按时间窗与容量上限裁剪。
    pub fn from_samples(capacity: usize, samples: Vec<ProbeSample>, now_ms: u64) -> Self {
        let mut ring = Self::new(capacity);
        let cutoff = now_ms.saturating_sub(MAX_HISTORY_WINDOW_MS);
        for sample in samples {
            if sample.at >= cutoff {
                ring.push_bounded(sample, cutoff);
            }
        }
        ring
    }

    /// 追加一条样本；满容时覆盖最早的一条。
    pub fn push(&mut self, sample: ProbeSample) {
        let cutoff = sample.at.saturating_sub(MAX_HISTORY_WINDOW_MS);
        self.push_bounded(sample, cutoff);
    }

    fn push_bounded(&mut self, sample: ProbeSample, cutoff_ms: u64) {
        while let Some(front) = self.samples.front() {
            if front.at < cutoff_ms {
                self.samples.pop_front();
            } else {
                break;
            }
        }
        if self.samples.len() >= self.capacity {
            self.samples.pop_front();
        }
        self.samples.push_back(sample);
    }

    /// 裁剪早于 `now_ms - 24h` 的过期样本。
    pub fn prune(&mut self, now_ms: u64) {
        let cutoff = now_ms.saturating_sub(MAX_HISTORY_WINDOW_MS);
        while let Some(front) = self.samples.front() {
            if front.at < cutoff {
                self.samples.pop_front();
            } else {
                break;
            }
        }
    }

    /// 导出全部样本（用于持久化）。
    pub fn all_samples(&self) -> Vec<ProbeSample> {
        self.samples.iter().cloned().collect()
    }

    /// 最新一次探测延迟（毫秒）。
    pub fn latest_rtt_ms(&self) -> Option<u32> {
        self.samples.back().and_then(|sample| sample.rtt_ms)
    }

    /// 丢包率（`0.0..=100.0`，保留一位小数）。无样本时为 `0.0`。
    pub fn loss_percent(&self) -> f32 {
        compute_loss_percent(self.samples.iter())
    }

    /// 生成面向卡片轮询的轻量目标快照（最多最近 [`DEFAULT_HISTORY_LEN`] 个点）。
    pub fn snapshot(&self, target: &ProbeMonitorTarget) -> MonitorProbeSnapshot {
        let skip = self.samples.len().saturating_sub(DEFAULT_HISTORY_LEN);
        let recent: Vec<ProbeSample> = self.samples.iter().skip(skip).cloned().collect();
        let latest_rtt_ms = recent.last().and_then(|s| s.rtt_ms);
        let loss_percent = compute_loss_percent(recent.iter());
        MonitorProbeSnapshot {
            id: target.id.clone(),
            name: target.name.clone(),
            host: target.host.clone(),
            port: target.port,
            latest_rtt_ms,
            loss_percent,
            samples: recent,
        }
    }

    /// 生成面向 24h 曲线视图的完整历史与统计快照。
    pub fn history_snapshot(
        &self,
        target: &ProbeMonitorTarget,
        window_ms: u64,
        now_ms: u64,
    ) -> MonitorHistorySnapshot {
        let cutoff = now_ms.saturating_sub(window_ms);
        let filtered: Vec<ProbeSample> = self
            .samples
            .iter()
            .filter(|s| s.at >= cutoff)
            .cloned()
            .collect();
        build_history_snapshot(target, filtered)
    }
}

fn compute_loss_percent<'a>(samples: impl Iterator<Item = &'a ProbeSample>) -> f32 {
    let mut total = 0usize;
    let mut lost = 0usize;
    for s in samples {
        total += 1;
        if s.rtt_ms.is_none() {
            lost += 1;
        }
    }
    if total == 0 {
        return 0.0;
    }
    let pct = (lost as f32 / total as f32) * 100.0;
    (pct * 10.0).round() / 10.0
}

fn build_history_snapshot(
    target: &ProbeMonitorTarget,
    samples: Vec<ProbeSample>,
) -> MonitorHistorySnapshot {
    let sample_count = samples.len();
    let loss_percent = compute_loss_percent(samples.iter());
    let mut sum: u64 = 0;
    let mut ok_count: u64 = 0;
    let mut min_rtt: Option<u32> = None;
    let mut max_rtt: Option<u32> = None;

    for s in &samples {
        if let Some(rtt) = s.rtt_ms {
            sum += u64::from(rtt);
            ok_count += 1;
            min_rtt = Some(min_rtt.map_or(rtt, |cur| cur.min(rtt)));
            max_rtt = Some(max_rtt.map_or(rtt, |cur| cur.max(rtt)));
        }
    }

    let avg_rtt_ms = if ok_count > 0 {
        let avg = (sum as f64 / ok_count as f64) as f32;
        Some((avg * 10.0).round() / 10.0)
    } else {
        None
    };

    MonitorHistorySnapshot {
        id: target.id.clone(),
        name: target.name.clone(),
        host: target.host.clone(),
        port: target.port,
        avg_rtt_ms,
        min_rtt_ms: min_rtt,
        max_rtt_ms: max_rtt,
        loss_percent,
        sample_count,
        samples,
    }
}

/// 合并多来源（如常驻 `berth serve` 与当前 `berth node`）的样本序列：按 `at` 去重升序并裁剪至 24h / 1440 点。
fn merge_samples(
    primary: Vec<ProbeSample>,
    secondary: Vec<ProbeSample>,
    now_ms: u64,
) -> Vec<ProbeSample> {
    let cutoff = now_ms.saturating_sub(MAX_HISTORY_WINDOW_MS);
    let mut by_at: BTreeMap<u64, Option<u32>> = BTreeMap::new();
    for s in secondary.into_iter().chain(primary) {
        if s.at >= cutoff {
            by_at.insert(s.at, s.rtt_ms);
        }
    }
    let skip = by_at.len().saturating_sub(MAX_HISTORY_LEN);
    by_at
        .into_iter()
        .skip(skip)
        .map(|(at, rtt_ms)| ProbeSample { at, rtt_ms })
        .collect()
}

/// 执行一次 TCP 握手延迟探测，成功返回耗时毫秒数，超时或失败返回 `None`。
/// 先完成 DNS 解析再开始计时，避免慢 DNS 污染纯 TCP 线路延迟。
pub async fn tcping_once(host: &str, port: u16, timeout: Duration) -> Option<u32> {
    let deadline = Instant::now() + timeout;
    let addrs: Vec<std::net::SocketAddr> = match tokio::time::timeout_at(
        tokio::time::Instant::from_std(deadline),
        tokio::net::lookup_host((host, port)),
    )
    .await
    {
        Ok(Ok(iter)) => iter.collect(),
        _ => return None,
    };
    if addrs.is_empty() {
        return None;
    }
    for addr in addrs {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        let start = Instant::now();
        if let Ok(Ok(stream)) = tokio::time::timeout(remaining, TcpStream::connect(addr)).await {
            drop(stream);
            let ms = start.elapsed().as_millis().min(u32::MAX as u128) as u32;
            return Some(ms);
        }
    }
    None
}

/// 历史持久化文件结构（`<dir>/probe-history.json`）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeHistoryFile {
    /// 按目标 id 存放的样本序列。
    #[serde(default)]
    monitors: HashMap<String, Vec<ProbeSample>>,
}

struct ProbeInner {
    state_path: PathBuf,
    config_path: PathBuf,
    history_path: PathBuf,
    config: ProbeRuntimeConfig,
    config_mtime: Option<SystemTime>,
    ledger: TrafficLedger,
    rings: HashMap<String, MonitorRing>,
    tasks: HashMap<String, (ProbeMonitorTarget, AbortHandle)>,
    traffic_task: Option<AbortHandle>,
    last_history_flush: Option<Instant>,
    history_dirty: bool,
}

impl ProbeInner {
    fn save_history_file(&mut self) {
        let now_ms = now_unix_ms();
        let disk = load_history_file(&self.history_path);
        let mut merged_map = HashMap::new();
        for (id, ring) in &mut self.rings {
            ring.prune(now_ms);
            let disk_samples = disk.monitors.get(id).cloned().unwrap_or_default();
            let merged = merge_samples(ring.all_samples(), disk_samples, now_ms);
            if !merged.is_empty() {
                merged_map.insert(id.clone(), merged);
            }
        }
        let file = ProbeHistoryFile {
            monitors: merged_map,
        };
        if atomic_write_json(&self.history_path, &file).is_ok() {
            self.last_history_flush = Some(Instant::now());
            self.history_dirty = false;
        }
    }

    /// 采一次网卡计数并记账。采样与记账在同一把锁里：分开做时并发的旧样本会晚到，
    /// 数字「变小」被当成重启，整机累计值又加一遍。没有配置流量配额时不采样。
    fn record_traffic(&mut self) -> Option<TrafficCycleSnapshot> {
        let cfg = self.config.traffic.clone()?;
        let now = now_unix_secs();
        let sample = crate::stats::collect_net()
            .and_then(|net| Ok((net, sysinfo::System::boot_time().map_err(|e| e.to_string())?)));
        let Ok((net, booted_at)) = sample else {
            return Some(self.ledger.snapshot(now, &cfg));
        };
        let snapshot = self
            .ledger
            .record(net.rx, net.tx, now, booted_at as i64, &cfg);
        let _ = self.ledger.save(&self.state_path);
        Some(snapshot)
    }

    fn maybe_flush_history(&mut self) {
        if !self.history_dirty {
            return;
        }
        let due = self
            .last_history_flush
            .is_none_or(|last| last.elapsed() >= HISTORY_FLUSH_INTERVAL);
        if due {
            self.save_history_file();
        }
    }
}

/// 节点探针运行时：管理周期流量账本、配置/24h 历史持久化与多目标 TCPing 后台任务。
pub struct ProbeRuntime {
    inner: Arc<Mutex<ProbeInner>>,
}

impl ProbeRuntime {
    /// 创建运行时并从 `state_path` 所在目录载入已有流量账本、探针配置与 24h 历史。
    pub fn new(state_path: PathBuf) -> Self {
        let dir = state_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let config_path = dir.join("probe-config.json");
        let history_path = dir.join("probe-history.json");

        let ledger = TrafficLedger::load(&state_path);
        let config = load_config_file(&config_path).unwrap_or_default();
        let config_mtime = file_mtime(&config_path);
        let history_file = load_history_file(&history_path);
        let now_ms = now_unix_ms();
        let mut rings = HashMap::new();
        for (id, samples) in history_file.monitors {
            let ring = MonitorRing::from_samples(MAX_HISTORY_LEN, samples, now_ms);
            if !ring.samples.is_empty() {
                rings.insert(id, ring);
            }
        }

        Self {
            inner: Arc::new(Mutex::new(ProbeInner {
                state_path,
                config_path,
                history_path,
                config,
                config_mtime,
                ledger,
                rings,
                tasks: HashMap::new(),
                traffic_task: None,
                last_history_flush: None,
                history_dirty: false,
            })),
        }
    }

    /// 本机的探针目录 `<data_dir>/devices/local`。宿主与 `berth node` 共用这一份；
    /// 旧版无头宿主直接写在 `data_dir` 下，首次用到时移过来。
    pub fn local_dir(data_dir: &Path) -> PathBuf {
        let dir = data_dir.join("devices").join("local");
        adopt_legacy_files(data_dir, &dir);
        dir
    }

    /// 以目录创建运行时（账本、配置与历史均保存在该目录下）。
    pub fn in_dir(dir: PathBuf) -> Self {
        Self::new(dir.join("probe-traffic.json"))
    }

    /// 在 Tokio 运行时上下文内启动后台采集任务（基于已加载的持久化配置）。
    /// 同时每 60 秒检查 `probe-config.json` 变更并推进流量记账，供 `berth serve` 常驻守护使用。
    pub fn start_background(&self) {
        let existing_cfg = {
            let guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.config.clone()
        };
        self.apply_config_tasks(existing_cfg, false);
        self.ensure_traffic_ticker();
    }

    /// 热更新探针配置：原子落盘 `probe-config.json`，增量调整 TCPing 与流量定时任务。
    pub fn sync(&self, config: ProbeRuntimeConfig) {
        self.apply_config_tasks(config, true);
        self.ensure_traffic_ticker();
    }

    /// 立即将 24h 历史落盘（供守护进程优雅退出前调用）。
    pub fn flush_history_now(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.save_history_file();
    }

    fn apply_config_tasks(&self, config: ProbeRuntimeConfig, persist: bool) {
        apply_config_tasks_inner(&self.inner, config, persist);
    }

    /// 确保后台定时流量记账与配置热加载任务运行（每 60s 一次）。
    fn ensure_traffic_ticker(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.traffic_task.is_some() {
            return;
        }
        let Ok(rt_handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let shared = Arc::clone(&self.inner);
        let handle = rt_handle.spawn(async move {
            let mut interval = tokio::time::interval(TRAFFIC_TICK_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // 跳过立即触发，等待首个周期
            interval.tick().await;
            loop {
                interval.tick().await;
                let (has_traffic, reloaded_cfg) = {
                    let mut guard = shared
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    // 检查同机其他进程（如 `berth node`）是否更新了 probe-config.json
                    let current_mtime = file_mtime(&guard.config_path);
                    let reloaded = if current_mtime.is_some() && current_mtime != guard.config_mtime
                    {
                        guard.config_mtime = current_mtime;
                        load_config_file(&guard.config_path)
                    } else {
                        None
                    };
                    guard.maybe_flush_history();
                    (guard.config.traffic.is_some(), reloaded)
                };

                if let Some(next_cfg) = reloaded_cfg {
                    apply_config_tasks_inner(&shared, next_cfg, false);
                }

                if has_traffic {
                    let shared = Arc::clone(&shared);
                    let _ = tokio::task::spawn_blocking(move || {
                        shared
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .record_traffic();
                    })
                    .await;
                }
            }
        });
        guard.traffic_task = Some(handle.abort_handle());
    }

    /// 采集当前探针轻量快照（周期流量 + 各目标最近 30 点环形历史）。
    pub fn snapshot(&self) -> ProbeSnapshot {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let traffic = guard.record_traffic();

        let monitors = guard
            .config
            .monitors
            .iter()
            .map(|target| {
                guard
                    .rings
                    .get(&target.id)
                    .map(|ring| ring.snapshot(target))
                    .unwrap_or_else(|| MonitorProbeSnapshot {
                        id: target.id.clone(),
                        name: target.name.clone(),
                        host: target.host.clone(),
                        port: target.port,
                        latest_rtt_ms: None,
                        loss_percent: 0.0,
                        samples: Vec::new(),
                    })
            })
            .collect();

        ProbeSnapshot {
            at: now_unix_ms(),
            traffic,
            monitors,
        }
    }

    /// 查询长周期（默认 24h，上限 24h）延迟历史样本与统计摘要。
    /// 自动合并磁盘上由常驻 `berth serve` 持续采集的历史样本，避免重连/重启断档。
    pub fn history(&self, hours: Option<u16>) -> ProbeHistorySnapshot {
        let hours = hours.unwrap_or(24).clamp(1, 24);
        let window_ms = u64::from(hours) * 3_600 * 1_000;
        let now_ms = now_unix_ms();
        let cutoff = now_ms.saturating_sub(window_ms);

        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let disk = load_history_file(&guard.history_path);

        let monitors = guard
            .config
            .monitors
            .iter()
            .map(|target| {
                let mem_samples = guard
                    .rings
                    .get(&target.id)
                    .map(MonitorRing::all_samples)
                    .unwrap_or_default();
                let disk_samples = disk.monitors.get(&target.id).cloned().unwrap_or_default();
                let merged: Vec<ProbeSample> = merge_samples(mem_samples, disk_samples, now_ms)
                    .into_iter()
                    .filter(|s| s.at >= cutoff)
                    .collect();
                build_history_snapshot(target, merged)
            })
            .collect();

        ProbeHistorySnapshot {
            at: now_ms,
            hours,
            monitors,
        }
    }
}

impl Drop for ProbeRuntime {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.history_dirty {
                guard.save_history_file();
            }
            for (_, (_, handle)) in guard.tasks.drain() {
                handle.abort();
            }
            if let Some(handle) = guard.traffic_task.take() {
                handle.abort();
            }
        }
    }
}

/// 把旧位置的探针文件并进 `dir`，之后旧位置不再有文件。
fn adopt_legacy_files(legacy: &Path, dir: &Path) {
    const TRAFFIC: &str = "probe-traffic.json";
    for name in [TRAFFIC, "probe-config.json", "probe-history.json"] {
        let (from, to) = (legacy.join(name), dir.join(name));
        if !from.is_file() {
            continue;
        }
        // 两本账都在时：旧版按「变小即重启」记账会虚高，本周期用量大过开机累计值就换成没虚高的那本。
        let replace = !to.exists() || name == TRAFFIC && {
            let (old, new) = (TrafficLedger::load(&from), TrafficLedger::load(&to));
            old.cycle_start == new.cycle_start && new.inflated() && !old.inflated()
        };
        // 失败时旧文件还在原处，下次启动再试。
        let _ = if replace {
            std::fs::create_dir_all(dir).and_then(|()| std::fs::rename(&from, &to))
        } else {
            std::fs::remove_file(&from)
        };
    }
}

fn apply_config_tasks_inner(
    inner: &Arc<Mutex<ProbeInner>>,
    config: ProbeRuntimeConfig,
    persist: bool,
) {
    let normalized = config.normalized();
    let mut guard = inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.config = normalized.clone();

    if persist {
        let _ = atomic_write_json(&guard.config_path, &normalized);
        guard.config_mtime = file_mtime(&guard.config_path);
    }

    let next_ids: HashMap<String, ProbeMonitorTarget> = normalized
        .monitors
        .into_iter()
        .map(|target| (target.id.clone(), target))
        .collect();

    let stale_ids: Vec<String> = guard
        .tasks
        .keys()
        .filter(|id| !next_ids.contains_key(*id))
        .cloned()
        .collect();
    for id in stale_ids {
        if let Some((_, handle)) = guard.tasks.remove(&id) {
            handle.abort();
        }
        guard.rings.remove(&id);
    }

    let mut to_spawn: Vec<ProbeMonitorTarget> = Vec::new();
    for (id, target) in next_ids {
        let needs_restart = match guard.tasks.get(&id) {
            Some((existing, _)) => existing.probe_key() != target.probe_key(),
            None => true,
        };
        if needs_restart {
            if let Some((_, old)) = guard.tasks.remove(&id) {
                old.abort();
            }
            guard
                .rings
                .entry(id)
                .or_insert_with(|| MonitorRing::new(MAX_HISTORY_LEN));
            to_spawn.push(target);
        } else if let Some((existing, _)) = guard.tasks.get_mut(&id) {
            existing.name = target.name;
        }
    }

    if persist {
        guard.save_history_file();
    }

    if let Ok(rt_handle) = tokio::runtime::Handle::try_current() {
        for target in to_spawn {
            let id = target.id.clone();
            let task_target = target.clone();
            let shared = Arc::clone(inner);
            let handle = rt_handle.spawn(async move {
                let mut interval =
                    tokio::time::interval(Duration::from_secs(task_target.interval_secs));
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    interval.tick().await;
                    let rtt_ms = tcping_once(
                        &task_target.host,
                        task_target.port,
                        DEFAULT_TCP_TIMEOUT,
                    )
                    .await;
                    let sample = ProbeSample {
                        at: now_unix_ms(),
                        rtt_ms,
                    };
                    let mut guard = shared
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Some(ring) = guard.rings.get_mut(&task_target.id) {
                        ring.push(sample);
                        guard.history_dirty = true;
                        guard.maybe_flush_history();
                    }
                }
            });
            guard.tasks.insert(id, (target, handle.abort_handle()));
        }
    }
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let payload = serde_json::to_vec_pretty(value)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, &payload).is_ok() && std::fs::rename(&tmp, path).is_ok() {
        return Ok(());
    }
    let _ = std::fs::remove_file(&tmp);
    std::fs::write(path, payload)
}

fn load_config_file(path: &Path) -> Option<ProbeRuntimeConfig> {
    let bytes = std::fs::read(path).ok()?;
    let cfg: ProbeRuntimeConfig = serde_json::from_slice(&bytes).ok()?;
    Some(cfg.normalized())
}

fn load_history_file(path: &Path) -> ProbeHistoryFile {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn file_mtime(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).ok()?.modified().ok()
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 根据 Unix 秒与每月重置日（`1..=28`），计算当前账单周期起点 `YYYY-MM-DD` 以及距离下次重置的天数。
pub fn cycle_bounds(now_unix_secs: i64, reset_day: u8) -> (String, u32) {
    let reset = reset_day.clamp(1, 28) as u32;
    let today_days = now_unix_secs.div_euclid(86_400);
    let (year, month, day) = civil_from_days(today_days);

    let (start_y, start_m, next_y, next_m) = if day >= reset {
        if month == 12 {
            (year, month, year + 1, 1)
        } else {
            (year, month, year, month + 1)
        }
    } else if month == 1 {
        (year - 1, 12, year, month)
    } else {
        (year, month - 1, year, month)
    };

    let next_days = days_from_civil(next_y, next_m, reset);
    let days_until_reset = (next_days - today_days).max(1) as u32;
    let cycle_start = format!("{start_y:04}-{start_m:02}-{reset:02}");
    (cycle_start, days_until_reset)
}

/// Howard Hinnant 公历算法：自 1970-01-01 起的整天数 → `(year, month, day)`。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

/// Howard Hinnant 公历算法：`(year, month, day)` → 自 1970-01-01 起的整天数。
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    fn unix_secs(year: i64, month: u32, day: u32) -> i64 {
        days_from_civil(year, month, day) * 86_400 + 3600
    }

    #[test]
    fn traffic_ledger_accumulates_recovers_on_reboot_and_resets_across_cycle() {
        let mut ledger = TrafficLedger::default();
        let cfg = TrafficQuotaConfig {
            limit_bytes: 1_000,
            reset_day: 15,
            mode: TrafficMode::Both,
        };

        let t1 = unix_secs(2026, 5, 16);
        let s1 = ledger.record(100, 200, t1, t1 - 9, &cfg);
        assert_eq!(s1.cycle_start, "2026-05-15");
        assert_eq!(s1.cycle_rx, 0);
        assert_eq!(s1.cycle_tx, 0);
        assert_eq!(s1.used_bytes, 0);
        assert_eq!(s1.remaining_bytes, 1_000);
        assert_eq!(s1.days_until_reset, 30);

        let s2 = ledger.record(150, 270, t1 + 60, t1 - 9, &cfg);
        assert_eq!(s2.cycle_rx, 50);
        assert_eq!(s2.cycle_tx, 70);
        assert_eq!(s2.used_bytes, 120);
        assert_eq!(s2.remaining_bytes, 880);

        let s3 = ledger.record(20, 30, t1 + 120, t1 + 90, &cfg);
        assert_eq!(s3.cycle_rx, 70);
        assert_eq!(s3.cycle_tx, 100);
        assert_eq!(s3.used_bytes, 170);
        assert_eq!(s3.remaining_bytes, 830);

        let t2 = unix_secs(2026, 6, 15);
        let s4 = ledger.record(500, 600, t2, t1 + 90, &cfg);
        assert_eq!(s4.cycle_start, "2026-06-15");
        assert_eq!(s4.cycle_rx, 0);
        assert_eq!(s4.cycle_tx, 0);
        assert_eq!(s4.used_bytes, 0);
        assert_eq!(s4.remaining_bytes, 1_000);
        assert_eq!(s4.days_until_reset, 30);

        let (start, days) = cycle_bounds(unix_secs(2026, 1, 10), 15);
        assert_eq!(start, "2025-12-15");
        assert_eq!(days, 5);
    }

    #[test]
    fn traffic_ledger_does_not_recount_when_counters_drop_without_reboot() {
        let cfg = TrafficQuotaConfig {
            limit_bytes: 10_000,
            reset_day: 1,
            mode: TrafficMode::Both,
        };
        let t = unix_secs(2026, 5, 20);
        let boot = t - 86_400;
        let mut ledger = TrafficLedger::default();
        ledger.record(1_000, 1_000, t, boot, &cfg);
        ledger.record(1_100, 1_100, t + 60, boot, &cfg);
        // 没有重启而数字变小：不能把 900 整个加进来。
        let dropped = ledger.record(900, 1_150, t + 120, boot, &cfg);
        assert_eq!((dropped.cycle_rx, dropped.cycle_tx), (100, 150));
        let next = ledger.record(950, 1_160, t + 180, boot, &cfg);
        assert_eq!((next.cycle_rx, next.cycle_tx), (150, 160));
        // 重启后首个样本已经超过旧值：仍从零算起。
        let rebooted = ledger.record(2_000, 2_000, t + 600, t + 300, &cfg);
        assert_eq!((rebooted.cycle_rx, rebooted.cycle_tx), (2_150, 2_160));
    }

    #[test]
    fn legacy_probe_files_move_once_and_replace_an_inflated_ledger() {
        let data = std::env::temp_dir().join(format!("berth-node-probe-legacy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data);
        let local = data.join("devices/local");
        let ledger = |cycle: u64| TrafficLedger {
            cycle_start: "2026-12-18".into(),
            last_rx: 132,
            last_tx: 137,
            cycle_rx: cycle,
            cycle_tx: cycle,
            initialized: true,
            ..Default::default()
        };
        ledger(36).save(&data.join("probe-traffic.json")).unwrap();
        ledger(751).save(&local.join("probe-traffic.json")).unwrap();
        std::fs::write(data.join("probe-config.json"), "{}").unwrap();

        assert_eq!(ProbeRuntime::local_dir(&data), local);
        let adopted = TrafficLedger::load(&local.join("probe-traffic.json"));
        assert_eq!(adopted, ledger(36));
        assert!(local.join("probe-config.json").exists());
        assert!(!data.join("probe-traffic.json").exists());
        assert!(!data.join("probe-config.json").exists());

        // 新位置没有虚高就保留新的，旧文件只清掉。
        ledger(5).save(&data.join("probe-traffic.json")).unwrap();
        ProbeRuntime::local_dir(&data);
        assert_eq!(TrafficLedger::load(&local.join("probe-traffic.json")), ledger(36));
        assert!(!data.join("probe-traffic.json").exists());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn traffic_modes_calculate_correctly() {
        let mut ledger = TrafficLedger::default();
        let t = unix_secs(2026, 5, 20);
        let base_cfg = TrafficQuotaConfig {
            limit_bytes: 500,
            reset_day: 1,
            mode: TrafficMode::Both,
        };
        ledger.record(100, 100, t, 0, &base_cfg);
        ledger.record(180, 350, t + 10, 0, &base_cfg);

        assert_eq!(ledger.snapshot(t + 10, &base_cfg).used_bytes, 330);
        assert_eq!(
            ledger
                .snapshot(
                    t + 10,
                    &TrafficQuotaConfig {
                        mode: TrafficMode::Tx,
                        ..base_cfg
                    }
                )
                .used_bytes,
            250
        );
        assert_eq!(
            ledger
                .snapshot(
                    t + 10,
                    &TrafficQuotaConfig {
                        mode: TrafficMode::Rx,
                        ..base_cfg
                    }
                )
                .used_bytes,
            80
        );
        assert_eq!(
            ledger
                .snapshot(
                    t + 10,
                    &TrafficQuotaConfig {
                        mode: TrafficMode::Max,
                        ..base_cfg
                    }
                )
                .used_bytes,
            250
        );
    }

    #[test]
    fn traffic_ledger_persists_and_reloads() {
        let dir = std::env::temp_dir().join(format!(
            "berth-node-probe-test-{}-{}",
            std::process::id(),
            now_unix_ms()
        ));
        let path = dir.join("probe-traffic.json");
        let cfg = TrafficQuotaConfig {
            limit_bytes: 10_000,
            reset_day: 1,
            mode: TrafficMode::Both,
        };
        let t = unix_secs(2026, 7, 5);
        let mut ledger = TrafficLedger::default();
        ledger.record(1000, 2000, t, 0, &cfg);
        ledger.record(1400, 2600, t + 5, 0, &cfg);
        ledger.save(&path).unwrap();

        let reloaded = TrafficLedger::load(&path);
        assert_eq!(reloaded, ledger);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn monitor_ring_overwrites_prunes_24h_and_computes_stats() {
        let mut ring = MonitorRing::new(4);
        assert_eq!(ring.loss_percent(), 0.0);
        assert_eq!(ring.latest_rtt_ms(), None);

        let base = 1_700_000_000_000u64;
        ring.push(ProbeSample {
            at: base + 1_000,
            rtt_ms: Some(12),
        });
        ring.push(ProbeSample {
            at: base + 2_000,
            rtt_ms: None,
        });
        ring.push(ProbeSample {
            at: base + 3_000,
            rtt_ms: Some(25),
        });
        ring.push(ProbeSample {
            at: base + 4_000,
            rtt_ms: Some(18),
        });
        assert_eq!(ring.loss_percent(), 25.0);
        assert_eq!(ring.latest_rtt_ms(), Some(18));

        ring.push(ProbeSample {
            at: base + 5_000,
            rtt_ms: None,
        });
        assert_eq!(ring.samples.len(), 4);
        assert_eq!(ring.samples.front().unwrap().at, base + 2_000);
        assert_eq!(ring.loss_percent(), 50.0);
        assert_eq!(ring.latest_rtt_ms(), None);

        // 验证 24h 窗口裁剪与 1440 点上限截断
        let now = base + MAX_HISTORY_WINDOW_MS + 10_000;
        let mut samples = vec![ProbeSample {
            at: base, // 超过 24h，应被裁剪
            rtt_ms: Some(99),
        }];
        for i in 0..1_500u64 {
            samples.push(ProbeSample {
                at: now - (1_500 - i) * 1_000,
                rtt_ms: if i % 10 == 0 { None } else { Some(20 + (i % 5) as u32) },
            });
        }
        let restored = MonitorRing::from_samples(MAX_HISTORY_LEN, samples, now);
        assert_eq!(restored.samples.len(), MAX_HISTORY_LEN);
        assert!(restored.samples.front().unwrap().at >= now - MAX_HISTORY_WINDOW_MS);

        let target = ProbeMonitorTarget {
            id: "t1".into(),
            name: "电信".into(),
            host: "1.1.1.1".into(),
            port: 443,
            interval_secs: 60,
        };
        // 卡片轻量快照只返回最近 30 个点
        let light = restored.snapshot(&target);
        assert_eq!(light.samples.len(), DEFAULT_HISTORY_LEN);

        // 24h 完整历史返回 1440 个点与统计摘要
        let hist = restored.history_snapshot(&target, MAX_HISTORY_WINDOW_MS, now);
        assert_eq!(hist.sample_count, MAX_HISTORY_LEN);
        assert_eq!(hist.min_rtt_ms, Some(20));
        assert_eq!(hist.max_rtt_ms, Some(24));
        assert!(hist.avg_rtt_ms.is_some());
        assert_eq!(hist.loss_percent, 10.0);
    }

    #[test]
    fn probe_config_and_history_persist_and_restore_across_restart() {
        let dir = std::env::temp_dir().join(format!(
            "berth-node-probe-persist-{}-{}",
            std::process::id(),
            now_unix_ms()
        ));
        let now = now_unix_ms();

        // 写入配置与模拟历史（含 1 条过期样本与 2 条有效样本）
        {
            let rt = ProbeRuntime::in_dir(dir.clone());
            rt.sync(ProbeRuntimeConfig {
                traffic: Some(TrafficQuotaConfig {
                    limit_bytes: 1024 * 1024 * 1024,
                    reset_day: 5,
                    mode: TrafficMode::Both,
                }),
                monitors: vec![ProbeMonitorTarget {
                    id: "ct".into(),
                    name: "电信".into(),
                    host: "1.1.1.1".into(),
                    port: 443,
                    interval_secs: 60,
                }],
            });
            let mut guard = rt.inner.lock().unwrap();
            let ring = guard.rings.entry("ct".into()).or_insert_with(|| MonitorRing::new(MAX_HISTORY_LEN));
            ring.samples.push_back(ProbeSample {
                at: now.saturating_sub(MAX_HISTORY_WINDOW_MS + 60_000),
                rtt_ms: Some(999),
            });
            ring.samples.push_back(ProbeSample {
                at: now - 120_000,
                rtt_ms: Some(30),
            });
            ring.samples.push_back(ProbeSample {
                at: now - 60_000,
                rtt_ms: Some(50),
            });
            guard.history_dirty = true;
            drop(guard);
            rt.flush_history_now();
        }

        // 模拟重启：重新创建 ProbeRuntime，应自动加载配置并恢复 24h 内样本（裁剪过期样本）
        let restarted = ProbeRuntime::in_dir(dir.clone());
        let hist = restarted.history(Some(24));
        assert_eq!(hist.hours, 24);
        assert_eq!(hist.monitors.len(), 1);
        assert_eq!(hist.monitors[0].id, "ct");
        assert_eq!(hist.monitors[0].sample_count, 2);
        assert_eq!(hist.monitors[0].min_rtt_ms, Some(30));
        assert_eq!(hist.monitors[0].max_rtt_ms, Some(50));
        assert_eq!(hist.monitors[0].avg_rtt_ms, Some(40.0));
        assert_eq!(hist.monitors[0].loss_percent, 0.0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn tcping_measures_loopback_and_detects_unreachable_port() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept_task = tokio::spawn(async move {
            let _ = listener.accept().await;
        });

        let rtt = tcping_once("127.0.0.1", port, Duration::from_secs(2)).await;
        assert!(rtt.is_some(), "回环监听端口应成功测出 RTT");
        accept_task.abort();

        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);

        let failed = tcping_once("127.0.0.1", closed_port, Duration::from_millis(500)).await;
        assert!(failed.is_none(), "未监听端口应记为丢包/None");
    }

    #[tokio::test]
    async fn probe_runtime_sync_and_snapshot_runs_loopback_probe() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept_task = tokio::spawn(async move {
            loop {
                if listener.accept().await.is_err() {
                    break;
                }
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "berth-node-probe-rt-{}-{}",
            std::process::id(),
            now_unix_ms()
        ));
        let runtime = ProbeRuntime::in_dir(dir.clone());
        runtime.sync(ProbeRuntimeConfig {
            traffic: Some(TrafficQuotaConfig {
                limit_bytes: 1024 * 1024 * 1024,
                reset_day: 1,
                mode: TrafficMode::Both,
            }),
            monitors: vec![ProbeMonitorTarget {
                id: "local".into(),
                name: "回环".into(),
                host: "127.0.0.1".into(),
                port,
                interval_secs: 10,
            }],
        });

        for _ in 0..40 {
            let snap = runtime.snapshot();
            if snap
                .monitors
                .first()
                .is_some_and(|m| !m.samples.is_empty())
            {
                assert!(snap.traffic.is_some());
                assert!(snap.monitors[0].latest_rtt_ms.is_some());
                assert_eq!(snap.monitors[0].loss_percent, 0.0);
                let hist = runtime.history(Some(24));
                assert_eq!(hist.monitors.len(), 1);
                assert!(hist.monitors[0].sample_count >= 1);
                accept_task.abort();
                let _ = std::fs::remove_dir_all(&dir);
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        accept_task.abort();
        let _ = std::fs::remove_dir_all(&dir);
        panic!("预期 ProbeRuntime 在启动后尽快产出首个 TCPing 样本");
    }
}
