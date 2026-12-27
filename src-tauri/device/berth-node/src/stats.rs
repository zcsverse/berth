//! 本机资源快照。探针与监控面板共用这一份；速率由调用方用相邻样本自己算。

use std::sync::{Condvar, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sysinfo::{Disks, Networks, System};

/// 一次采集。字节为单位；`at` 是毫秒；`uptime` 是秒；没有负载均值时 `load` 为 `null`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Stats {
    /// 采集时刻（Unix 毫秒）。
    pub at: u64,
    /// 主机名。
    pub host: String,
    /// 系统名，如 `Ubuntu 24.04`。
    pub os: String,
    /// 架构。
    pub arch: String,
    /// 开机至今的秒数。
    pub uptime: u64,
    /// CPU。
    pub cpu: Cpu,
    /// 1 / 5 / 15 分钟负载；Windows 没有则为 `null`。
    pub load: Option<[f64; 3]>,
    /// 内存。已用 = 总量 − 可用；macOS 与「活动监视器」同口径。
    pub memory: Bytes,
    /// 交换区。
    pub swap: Bytes,
    /// 磁盘（已过滤、按设备去重）。
    pub disks: Vec<DiskStat>,
    /// 网卡累计字节（已过滤回环与虚拟网卡）。
    pub net: Net,
    /// 网卡地址（同一过滤规则；IPv4 在前，不含回环与链路本地）。旧版节点不报。
    #[serde(default)]
    pub addrs: Vec<String>,
}

/// CPU 占用与逻辑核数。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cpu {
    /// 整机占用，0–100。
    pub percent: f32,
    /// 逻辑核数。
    pub cores: usize,
}

/// 已用与总量（字节）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Bytes {
    /// 已用。
    pub used: u64,
    /// 总量。
    pub total: u64,
}

/// 一块盘。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiskStat {
    /// 挂载点。
    pub mount: String,
    /// 已用字节。
    pub used: u64,
    /// 总字节。
    pub total: u64,
}

/// 累计收发字节。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Net {
    /// 接收。
    pub rx: u64,
    /// 发送。
    pub tx: u64,
}

struct Sampler {
    system: System,
    networks: Networks,
    disks: Disks,
    primed: bool,
}

/// 采集状态：同一时刻只有一个采集线程，调用方共享它的结果。
#[derive(Default)]
struct Shared {
    /// 空闲的采样器；采集线程拿走、做完放回。
    sampler: Option<Sampler>,
    /// 有采集线程在跑。
    busy: bool,
    /// 已完成的采集次数。
    done: u64,
    /// 最近一次采集的结果。
    last: Option<Result<Stats, String>>,
}

static STATE: LazyLock<(Mutex<Shared>, Condvar)> = LazyLock::new(Default::default);

/// 等一次采集的上限。`statvfs` 碰到挂死的网络盘 / FUSE 会永久阻塞：调用方超时返回，
/// 不跟着卡在阻塞线程池里（2026-12 一个挂死的 FUSE 挂载让宿主 512 个阻塞线程全部卡死）。
const SAMPLE_TIMEOUT: Duration = Duration::from_secs(2);

/// 采一次。`System` / `Networks` / `Disks` 常驻；第一次补采一次才有 CPU%。
/// 采集在独立线程里做，并发调用共享同一次结果；超过 [`SAMPLE_TIMEOUT`] 返回错误。
// ponytail: 采集卡死时那个线程连同采样器一起丢掉，之后每次都超时，直到它自己返回；不会多卡第二个线程。
pub fn collect() -> Result<Stats, String> {
    let (lock, ready) = &*STATE;
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let target = state.done + 1;
    if !state.busy {
        let sampler = state.sampler.take();
        std::thread::Builder::new()
            .name("berth-stats".into())
            .spawn(move || sample_into_state(sampler))
            .map_err(|error| error.to_string())?;
        state.busy = true;
    }
    let (state, wait) = ready
        .wait_timeout_while(state, SAMPLE_TIMEOUT, |state| state.done < target)
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if wait.timed_out() {
        return Err("stats sampling timed out".into());
    }
    state.last.clone().expect("sample finished")
}

/// 采集线程：采一次，结果与采样器放回共享状态并唤醒等待者。
fn sample_into_state(sampler: Option<Sampler>) {
    let (sampler, result) = match sampler.map_or_else(Sampler::open, Ok) {
        Ok(mut sampler) => {
            let result = sampler.sample();
            (Some(sampler), result)
        }
        Err(error) => (None, Err(error)),
    };
    let (lock, ready) = &*STATE;
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    state.sampler = sampler;
    state.last = Some(result);
    state.done += 1;
    state.busy = false;
    ready.notify_all();
}

/// 仅采集当前网卡累计收发字节（与 [`collect`] 使用同一过滤规则，无 CPU 采样等待）。
pub fn collect_net() -> Result<Net, String> {
    let networks = Networks::new_with_refreshed_list().map_err(|error| error.to_string())?;
    let mut rx = 0u64;
    let mut tx = 0u64;
    for (name, data) in networks.iter() {
        if !keep_nic(&name.to_string_lossy()) {
            continue;
        }
        rx = rx.saturating_add(data.total_received());
        tx = tx.saturating_add(data.total_transmitted());
    }
    Ok(Net { rx, tx })
}

impl Sampler {
    fn open() -> Result<Self, String> {
        Ok(Self {
            system: System::new().map_err(|error| error.to_string())?,
            networks: Networks::new().map_err(|error| error.to_string())?,
            disks: Disks::new().map_err(|error| error.to_string())?,
            primed: false,
        })
    }

    fn sample(&mut self) -> Result<Stats, String> {
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        if !self.primed {
            std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
            self.system.refresh_cpu_usage();
            self.primed = true;
        }
        self.networks.refresh(true);
        self.disks.refresh(true);

        let total = self.system.total_memory();
        let swap_total = self.system.total_swap();
        let mut rx = 0u64;
        let mut tx = 0u64;
        let mut ips = Vec::new();
        for (name, data) in self.networks.iter() {
            if !keep_nic(&name.to_string_lossy()) {
                continue;
            }
            rx = rx.saturating_add(data.total_received());
            tx = tx.saturating_add(data.total_transmitted());
            ips.extend(data.ip_networks().iter().map(|network| network.addr));
        }
        let disks = self
            .disks
            .iter()
            .filter_map(|disk| {
                let fs = disk.file_system().to_string_lossy();
                let mount = disk.mount_point().to_string_lossy().into_owned();
                let total = disk.total_space();
                if skip_disk(&fs, &mount, total) {
                    return None;
                }
                Some((
                    disk.name().to_string_lossy().into_owned(),
                    DiskStat {
                        mount,
                        used: total.saturating_sub(disk.available_space()),
                        total,
                    },
                ))
            })
            .collect::<Vec<_>>();

        Ok(Stats {
            at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_millis() as u64)
                .unwrap_or(0),
            host: System::host_name().unwrap_or_else(|_| "localhost".into()),
            os: System::long_os_version()
                .or_else(|_| System::name())
                .unwrap_or_else(|_| std::env::consts::OS.into()),
            arch: std::env::consts::ARCH.into(),
            uptime: System::uptime().unwrap_or(0),
            cpu: Cpu {
                percent: round1(self.system.global_cpu_usage()),
                cores: self.system.cpus().len(),
            },
            load: System::load_average()
                .ok()
                .map(|avg| [avg.one, avg.five, avg.fifteen]),
            memory: Bytes {
                // macOS 的 available 把正在用的活跃页也算进去；used 与「活动监视器」的已使用内存同口径。
                used: if cfg!(target_os = "macos") {
                    self.system.used_memory()
                } else {
                    total.saturating_sub(self.system.available_memory())
                },
                total,
            },
            swap: Bytes {
                used: swap_total.saturating_sub(self.system.free_swap()),
                total: swap_total,
            },
            disks: dedupe_disks(disks),
            net: Net { rx, tx },
            addrs: display_addrs(ips),
        })
    }
}

/// 给人看的地址：去掉回环、链路本地，去重，IPv4 在前。
fn display_addrs(mut ips: Vec<std::net::IpAddr>) -> Vec<String> {
    use std::net::IpAddr;
    ips.retain(|ip| match ip {
        IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_link_local() && !v4.is_unspecified(),
        // fe80::/10
        IpAddr::V6(v6) => {
            !v6.is_loopback() && !v6.is_unspecified() && (v6.segments()[0] & 0xffc0) != 0xfe80
        }
    });
    // IpAddr 的顺序就是 V4 在 V6 前；排序后去重才完整。
    ips.sort();
    ips.dedup();
    ips.into_iter().map(|ip| ip.to_string()).collect()
}

fn round1(value: f32) -> f32 {
    (value * 10.0).round() / 10.0
}

/// 回环与虚拟网卡不计入，避免网速被算两次。
fn keep_nic(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    if name == "lo" || (name.starts_with("lo") && name[2..].chars().all(|c| c.is_ascii_digit())) {
        return false;
    }
    const PREFIXES: &[&str] = &[
        "docker",
        "veth",
        "br-",
        "virbr",
        "utun",
        "awdl",
        "llw",
        "bridge",
        "vethernet",
        "loopback",
    ];
    !PREFIXES.iter().any(|prefix| name.starts_with(prefix))
}

/// tmpfs / overlay / snap / APFS 系统卷 / 空盘不进列表。
fn skip_disk(fs: &str, mount: &str, total: u64) -> bool {
    if total == 0 {
        return true;
    }
    if matches!(
        fs.to_ascii_lowercase().as_str(),
        "tmpfs" | "devtmpfs" | "overlay" | "squashfs"
    ) {
        return true;
    }
    let mount = mount.replace('\\', "/");
    if mount.starts_with("/snap/") || mount.starts_with("/var/lib/snapd") {
        return true;
    }
    if let Some(rest) = mount.strip_prefix("/System/Volumes/") {
        let volume = rest.split('/').next().unwrap_or("");
        if volume != "Data" {
            return true;
        }
    }
    false
}

/// 同一设备只留最短挂载点。设备名为空时按挂载点各自保留。
fn dedupe_disks(disks: impl IntoIterator<Item = (String, DiskStat)>) -> Vec<DiskStat> {
    let mut by_device: Vec<(String, DiskStat)> = Vec::new();
    for (device, disk) in disks {
        let key = if device.is_empty() {
            disk.mount.clone()
        } else {
            device
        };
        match by_device.iter_mut().find(|(name, _)| *name == key) {
            Some((_, kept)) if disk.mount.len() < kept.mount.len() => *kept = disk,
            Some(_) => {}
            None => by_device.push((key, disk)),
        }
    }
    by_device.into_iter().map(|(_, disk)| disk).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Request;
    use crate::frame::Priority;

    #[test]
    fn stats_concurrent_collects_share_one_sample() {
        let threads: Vec<_> = (0..8).map(|_| std::thread::spawn(collect)).collect();
        for thread in threads {
            let stats = thread.join().unwrap().expect("collect");
            assert!(stats.cpu.cores > 0);
        }
    }

    #[test]
    fn stats_nic_filter_drops_loopback_and_virtual() {
        assert!(!keep_nic("lo"));
        assert!(!keep_nic("lo0"));
        assert!(!keep_nic("docker0"));
        assert!(!keep_nic("veth123"));
        assert!(!keep_nic("br-abc"));
        assert!(!keep_nic("virbr0"));
        assert!(!keep_nic("utun0"));
        assert!(!keep_nic("awdl0"));
        assert!(!keep_nic("llw0"));
        assert!(!keep_nic("bridge0"));
        assert!(!keep_nic("vEthernet (WSL)"));
        assert!(!keep_nic("Loopback Pseudo-Interface 1"));
        assert!(keep_nic("eth0"));
        assert!(keep_nic("en0"));
        assert!(keep_nic("wlan0"));
    }

    #[test]
    fn display_addrs_drops_loopback_and_link_local_and_puts_ipv4_first() {
        let ips = ["fe80::1", "2001:db8::1", "127.0.0.1", "169.254.1.1", "192.168.1.5", "::1"]
            .iter()
            .map(|ip| ip.parse().unwrap())
            .collect();
        assert_eq!(display_addrs(ips), ["192.168.1.5", "2001:db8::1"]);
    }

    #[test]
    fn stats_disk_filter_and_dedupe() {
        assert!(skip_disk("tmpfs", "/run", 10));
        assert!(skip_disk("devtmpfs", "/dev", 10));
        assert!(skip_disk("overlay", "/merged", 10));
        assert!(skip_disk("squashfs", "/snap/core/1", 10));
        assert!(skip_disk("ext4", "/", 0));
        assert!(skip_disk("ext4", "/snap/core/1", 10));
        assert!(skip_disk("apfs", "/System/Volumes/VM", 10));
        assert!(skip_disk("apfs", "/System/Volumes/Preboot", 10));
        assert!(!skip_disk("apfs", "/System/Volumes/Data", 10));
        assert!(!skip_disk("ext4", "/", 10));
        assert!(!skip_disk("NTFS", "C:\\", 10));

        let disk = |mount: &str| DiskStat {
            mount: mount.into(),
            used: 1,
            total: 2,
        };
        assert_eq!(
            dedupe_disks([
                ("/dev/a".into(), disk("/home")),
                ("/dev/a".into(), disk("/")),
                ("/dev/b".into(), disk("/data")),
            ]),
            vec![disk("/"), disk("/data")]
        );
    }

    #[test]
    fn stats_request_encodes_as_op_stats() {
        let request = Request::Stats;
        assert!(!request.tunnel());
        assert_eq!(request.priority(), Priority::Normal);
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(json, serde_json::json!({"op": "stats"}));
        assert_eq!(serde_json::from_value::<Request>(json).unwrap(), request);
    }

    #[test]
    fn stats_collect_smoke() {
        let first = collect().unwrap();
        assert!(first.cpu.cores > 0);
        assert!(first.memory.total > 0);
        let second = collect().unwrap();
        assert!(second.at >= first.at);
    }
}
