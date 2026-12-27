//! 大内容给终端让路：匀速地发，线路上一开始排队就放慢，不把上行塞满。
//!
//! 传得再快也不如终端跟手重要：塞满之后，同一条线路上的每次按键都要排在这些数据后面。

use std::convert::Infallible;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::task::{ready, Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body::{Body, Frame, SizeHint};
use tokio::time::{sleep_until, Instant, Sleep};

/// 一次交给网络的大小：小到不会自己造成一阵排队。
const PIECE_BYTES: usize = 8 * 1024;
const START_RATE: f64 = 128.0 * 1024.0;
const MIN_RATE: f64 = 16.0 * 1024.0;
const MAX_RATE: f64 = 1024.0 * 1024.0 * 1024.0;
/// 隔多久量一次排队。
const PROBE_EVERY: Duration = Duration::from_millis(250);
/// 小请求比最顺的时候多花这么久（秒），就是在排队。
const QUEUEING: f64 = 0.06;

/// 按给定速度（每秒字节数，可以中途变）发出的正文。
pub(crate) struct PacedBody<R> {
    rest: Bytes,
    rate: R,
    next: Instant,
    sleep: Pin<Box<Sleep>>,
}

impl<R: Fn() -> f64> PacedBody<R> {
    pub(crate) fn new(bytes: impl Into<Bytes>, rate: R) -> Self {
        let next = Instant::now();
        Self { rest: bytes.into(), rate, next, sleep: Box::pin(sleep_until(next)) }
    }
}

impl<R: Fn() -> f64 + Unpin> Body for PacedBody<R> {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        let this = self.get_mut();
        if this.rest.is_empty() {
            return Poll::Ready(None);
        }
        let now = Instant::now();
        if this.next > now {
            this.sleep.as_mut().reset(this.next);
            ready!(this.sleep.as_mut().poll(cx));
        }
        let piece = this.rest.split_to(PIECE_BYTES.min(this.rest.len()));
        // 落后太多（线路一时发不动）就不追了，追赶会变成一阵猛发。
        this.next = this.next.max(now) + Duration::from_secs_f64(piece.len() as f64 / (this.rate)().clamp(MIN_RATE, MAX_RATE));
        Poll::Ready(Some(Ok(Frame::data(piece))))
    }

    fn is_end_stream(&self) -> bool {
        self.rest.is_empty()
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.rest.len() as u64)
    }
}

/// 一次传输里每条通道该用多快。传的同时一直发很小的请求，它们花的时间就是终端会感到的延迟：
/// 没变长就加速，持续变长就是排队了，降下来。只看大块自己的耗时分不清排队与丢包重传。
pub(crate) struct Pace(Mutex<State>);

struct State {
    rate: f64,
    /// 小请求最快一次的耗时（秒），即线路没排队时的往返。
    base: Option<f64>,
    /// 上一次比 `base` 多花了多久。
    queued: f64,
    /// 还没碰到过排队：加得快些。
    probing: bool,
}

impl Pace {
    pub(crate) fn new() -> Self {
        Self(Mutex::new(State { rate: START_RATE, base: None, queued: 0.0, probing: true }))
    }

    pub(crate) fn rate(&self) -> f64 {
        self.0.lock().expect("pace lock").rate
    }

    /// 一直量下去；`probe` 是一次很小的请求。
    pub(crate) async fn watch<F: Future<Output = bool>>(&self, probe: impl Fn() -> F) -> Infallible {
        loop {
            let start = Instant::now();
            if probe().await {
                self.observed(start.elapsed());
            }
            tokio::time::sleep(PROBE_EVERY).await;
        }
    }

    fn observed(&self, took: Duration) {
        let mut state = self.0.lock().expect("pace lock");
        let took = took.as_secs_f64();
        let Some(base) = state.base else {
            state.base = Some(took);
            return;
        };
        state.base = Some(base.min(took));
        let queued = (took - base).max(0.0);
        if queued <= QUEUEING {
            let faster = if state.probing { 1.5 } else { 1.02 };
            state.rate = (state.rate * faster).min(MAX_RATE);
        } else if state.queued > QUEUEING && queued > state.queued * 0.9 {
            // 连着两次才算，单独一次多半是丢了个包；已经在变短的等它排空。
            state.probing = false;
            state.rate = (state.rate * 0.7).max(MIN_RATE);
        }
        state.queued = queued;
    }

    /// 传完一块：速度不能比实际传出去的高太多，否则线路变差时要降很久才有用。
    pub(crate) fn finished(&self, size: usize, elapsed: Duration) {
        let mut state = self.0.lock().expect("pace lock");
        let ceiling = 2.0 * size as f64 / elapsed.as_secs_f64().max(0.001);
        state.rate = state.rate.min(ceiling).max(MIN_RATE);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_paced_body_takes_as_long_as_its_rate_says() {
        let mut body = Box::pin(PacedBody::new(vec![7u8; 64 * 1024], || 64.0 * 1024.0));
        assert_eq!(body.size_hint().exact(), Some(64 * 1024));
        let (start, mut size) = (Instant::now(), 0);
        while let Some(frame) = std::future::poll_fn(|cx| body.as_mut().poll_frame(cx)).await {
            size += frame.unwrap().into_data().unwrap().len();
        }
        assert_eq!(size, 64 * 1024);
        let took = start.elapsed().as_secs_f64();
        assert!((0.8..1.1).contains(&took), "{took}");
    }

    /// 线路每条通道只跑得动 `line`：摸清之后队伍一直很短，又没把速度降得太低；偶尔丢包不影响。
    #[test]
    fn the_line_never_stays_full_yet_most_of_it_is_used() {
        for line in [50.0 * 1024.0, 2.0 * 1024.0 * 1024.0] {
            let (pace, rtt, mut queued) = (Pace::new(), 0.1, 0.0f64);
            let (mut longest, mut total) = (0.0f64, 0.0);
            for round in 0..500 {
                let took = rtt + queued + if round % 17 == 16 { 0.2 } else { 0.0 };
                pace.observed(Duration::from_secs_f64(took));
                let rate = pace.rate();
                queued = (queued + (rate / line - 1.0) * (took + PROBE_EVERY.as_secs_f64())).max(0.0);
                if round >= 100 {
                    longest = longest.max(queued);
                    total += rate;
                }
            }
            assert!(longest < 0.25, "排了 {longest} 秒");
            assert!(total / 400.0 > 0.75 * line, "{line} 的线路只用了 {}", total / 400.0);
        }
    }
}
