//! Mic registry and the two WebSocket endpoints: phones push pitch frames,
//! host UIs subscribe to them.
//!
//! `/ws/mic` is reachable by any device on the LAN, so everything a phone
//! sends is bounded (see [`Limits`]):
//! - message size (the socket closes on a larger message), frames per batch,
//!   name and user-agent length, `device_id` format;
//! - messages per second per connection (excess is dropped; a sustained
//!   flood closes the connection);
//! - concurrent mic connections, in total and per client address;
//! - distinct phone identities per server run, in total and per address, so
//!   a guest cannot grow the host's list of known phones without bound;
//! - writes to a phone or a host that stops reading time out, and hosts that
//!   fall behind skip events (bounded broadcast channel) instead of queueing
//!   them;
//! - malformed messages are logged at most once per interval per connection.
//!
//! Per-address limits do not apply to loopback clients (the host machine
//! itself, e.g. automated tests), unless [`Limits::limit_loopback`] is set.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    net::{IpAddr, SocketAddr},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    extract::{
        WebSocketUpgrade,
        ws::{CloseFrame, Message, Utf8Bytes, WebSocket, close_code},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
};
use futures_util::{Sink, SinkExt, StreamExt};
use serde::Serialize;
use tokio::sync::{broadcast, mpsc};

use crate::protocol::{HostToServer, MicInfo, MicToServer, PitchFrame, ServerToHost, ServerToMic};

/// Abuse limits of the mic relay. [`Limits::default`] is what the server uses.
#[derive(Clone, Debug)]
pub struct Limits {
    /// Largest accepted WebSocket message from a phone, bytes. A normal batch
    /// is ~5 frames of at most ~90 bytes of JSON each (`docs/mic-protocol.md`);
    /// this leaves room for a phone whose send timer was throttled for a few
    /// seconds ([`Limits::max_frames_per_batch`] frames).
    pub max_message_bytes: usize,
    /// Frames kept from one batch (the newest ones).
    pub max_frames_per_batch: usize,
    /// Characters kept of `hello.name` / `hello.user_agent`.
    pub max_name_chars: usize,
    pub max_user_agent_chars: usize,
    /// Messages per second a connection may send on average, and in a burst.
    /// A phone sends ~50 frame batches per second plus 8 pings every 5 s, and
    /// catches up with a burst after its Wi-Fi stalled.
    pub msg_rate: f64,
    pub msg_burst: f64,
    /// More messages dropped than this within one second closes the socket.
    pub max_dropped_per_sec: u32,
    /// Concurrent mic connections, in total and per client address.
    pub max_mics: usize,
    pub max_mics_per_ip: usize,
    /// Distinct phone identities (`device_id`, else the name) accepted per
    /// server run, in total and per client address.
    pub max_devices: usize,
    pub max_devices_per_ip: usize,
    /// Apply the per-address limits to loopback clients too (tests).
    pub limit_loopback: bool,
    /// A connection that sends nothing for this long is closed (phone asleep).
    pub idle_timeout: Duration,
    /// A write that does not complete in this time closes the connection.
    pub send_timeout: Duration,
    /// Host subscribers that fall further behind than this many events skip
    /// the oldest ones.
    pub host_backlog: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_message_bytes: 32 * 1024,
            max_frames_per_batch: 256,
            max_name_chars: 24,
            max_user_agent_chars: 256,
            msg_rate: 120.0,
            msg_burst: 300.0,
            max_dropped_per_sec: 400,
            max_mics: 32,
            max_mics_per_ip: 4,
            max_devices: 256,
            max_devices_per_ip: 16,
            limit_loopback: false,
            idle_timeout: Duration::from_secs(15),
            send_timeout: Duration::from_secs(5),
            host_backlog: 512,
        }
    }
}

/// Largest message accepted from a host UI (it only sends pings).
const MAX_HOST_MESSAGE: usize = 4 * 1024;
/// At most one log line per this interval per connection for bad input.
const LOG_INTERVAL: Duration = Duration::from_secs(10);

pub struct Relay {
    start: Instant,
    pub phone_url: String,
    limits: Limits,
    next_mic_id: AtomicU32,
    mics: Mutex<BTreeMap<u32, MicInfo>>,
    slots: Mutex<Slots>,
    /// Pre-serialized [`ServerToHost`] events for all host subscribers.
    events: broadcast::Sender<Utf8Bytes>,
}

#[derive(Default)]
struct Slots {
    connections: usize,
    per_ip: HashMap<IpAddr, usize>,
    devices: HashSet<String>,
    devices_per_ip: HashMap<IpAddr, HashSet<String>>,
}

/// One admitted mic connection; frees its slot when dropped.
pub struct MicSlot {
    relay: Arc<Relay>,
    ip: IpAddr,
    per_ip: bool,
}

impl Drop for MicSlot {
    fn drop(&mut self) {
        let mut s = self.relay.lock_slots();
        s.connections = s.connections.saturating_sub(1);
        if self.per_ip
            && let Some(n) = s.per_ip.get_mut(&self.ip)
        {
            *n = n.saturating_sub(1);
            if *n == 0 {
                s.per_ip.remove(&self.ip);
            }
        }
    }
}

impl Relay {
    pub fn new(phone_url: String) -> Arc<Self> {
        Self::with_limits(phone_url, Limits::default())
    }

    pub fn with_limits(phone_url: String, limits: Limits) -> Arc<Self> {
        Arc::new(Self {
            start: Instant::now(),
            phone_url,
            next_mic_id: AtomicU32::new(1),
            mics: Mutex::default(),
            slots: Mutex::default(),
            events: broadcast::channel(limits.host_backlog.max(1)).0,
            limits,
        })
    }

    /// Host clock: ms since server start.
    pub fn now_ms(&self) -> f64 {
        self.start.elapsed().as_secs_f64() * 1000.0
    }

    fn publish(&self, event: &ServerToHost) {
        // No subscribers is fine.
        let _ = self.events.send(to_text(event));
    }

    fn lock_mics(&self) -> std::sync::MutexGuard<'_, BTreeMap<u32, MicInfo>> {
        self.mics.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_slots(&self) -> std::sync::MutexGuard<'_, Slots> {
        self.slots.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn per_ip_limited(&self, ip: IpAddr) -> bool {
        self.limits.limit_loopback || !ip.is_loopback()
    }

    /// Admits one more mic connection from `ip`, or `None` when a cap is reached.
    pub fn try_slot(self: &Arc<Self>, ip: IpAddr) -> Option<MicSlot> {
        let per_ip = self.per_ip_limited(ip);
        let mut s = self.lock_slots();
        if s.connections >= self.limits.max_mics {
            return None;
        }
        if per_ip {
            let n = s.per_ip.entry(ip).or_default();
            if *n >= self.limits.max_mics_per_ip {
                return None;
            }
            *n += 1;
        }
        s.connections += 1;
        Some(MicSlot {
            relay: Arc::clone(self),
            ip,
            per_ip,
        })
    }

    /// Records a phone identity; `false` if it is new and a cap is reached.
    fn admit_device(&self, ip: IpAddr, identity: &str) -> bool {
        let per_ip = self.per_ip_limited(ip);
        let mut s = self.lock_slots();
        if s.devices.contains(identity) {
            return true;
        }
        if s.devices.len() >= self.limits.max_devices {
            return false;
        }
        if per_ip {
            let mine = s.devices_per_ip.entry(ip).or_default();
            if mine.len() >= self.limits.max_devices_per_ip {
                return false;
            }
            mine.insert(identity.to_string());
        }
        s.devices.insert(identity.to_string());
        true
    }

    /// `GET /ws/mic`: admits the connection (caps) and upgrades it with the
    /// message size limits.
    pub fn mic_upgrade(self: &Arc<Self>, ws: WebSocketUpgrade, remote: SocketAddr) -> Response {
        let Some(slot) = self.try_slot(remote.ip()) else {
            tracing::debug!(%remote, "mic refused: too many connections");
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                "too many microphones are connected",
            )
                .into_response();
        };
        let relay = Arc::clone(self);
        let max = self.limits.max_message_bytes;
        ws.max_message_size(max)
            .max_frame_size(max)
            .on_upgrade(move |socket| relay.handle_mic(socket, remote, slot))
    }

    /// `GET /ws/host` (loopback only).
    pub fn host_upgrade(self: &Arc<Self>, ws: WebSocketUpgrade) -> Response {
        let relay = Arc::clone(self);
        ws.max_message_size(MAX_HOST_MESSAGE)
            .max_frame_size(MAX_HOST_MESSAGE)
            .on_upgrade(move |socket| relay.handle_host(socket))
    }

    pub async fn handle_mic(self: Arc<Self>, socket: WebSocket, remote: SocketAddr, slot: MicSlot) {
        let _slot = slot;
        let mic_id = self.next_mic_id.fetch_add(1, Ordering::Relaxed);
        let (mut tx, mut rx) = socket.split();
        let send_timeout = self.limits.send_timeout;
        tracing::info!(mic_id, %remote, "mic connected");

        let welcome = ServerToMic::Welcome {
            mic_id,
            host_time_ms: self.now_ms(),
        };
        if !send_timed(&mut tx, Message::Text(to_text(&welcome)), send_timeout).await {
            return;
        }

        let mut bucket = TokenBucket::new(self.limits.msg_rate, self.limits.msg_burst);
        let mut dropped = DropWindow::default();
        let mut bad_log = LogLimit::default();
        let mut said_hello = false;
        loop {
            let msg = match tokio::time::timeout(self.limits.idle_timeout, rx.next()).await {
                Ok(Some(Ok(msg))) => msg,
                Ok(Some(Err(e))) => {
                    // Also: a message over the size limit.
                    tracing::debug!(mic_id, "mic socket error: {e}");
                    break;
                }
                Ok(None) => break,
                Err(_) => {
                    tracing::info!(mic_id, "mic idle timeout");
                    break;
                }
            };
            let received = self.now_ms();
            if !bucket.take() {
                if dropped.hit(self.limits.max_dropped_per_sec) {
                    tracing::warn!(mic_id, %remote, "mic flooding; closing");
                    let _ = send_timed(
                        &mut tx,
                        close(close_code::POLICY, "too many messages"),
                        send_timeout,
                    )
                    .await;
                    break;
                }
                continue;
            }
            let text = match msg {
                Message::Text(t) => t,
                Message::Close(_) => break,
                _ => continue,
            };
            let msg: MicToServer = match serde_json::from_str(&text) {
                Ok(m) => m,
                Err(e) => {
                    if let Some(suppressed) = bad_log.hit() {
                        tracing::warn!(mic_id, suppressed, "bad mic message: {e}");
                    }
                    continue;
                }
            };
            match msg {
                MicToServer::Ping { id, t0 } => {
                    let pong = ServerToMic::Pong {
                        id,
                        t0,
                        t1: received,
                        t2: self.now_ms(),
                    };
                    if !send_timed(&mut tx, Message::Text(to_text(&pong)), send_timeout).await {
                        break;
                    }
                }
                MicToServer::Hello {
                    name,
                    user_agent,
                    sample_rate,
                    device_id,
                    gecko,
                } => {
                    let name = clean_text(&name, self.limits.max_name_chars);
                    let name = if name.is_empty() {
                        "Phone".into()
                    } else {
                        name
                    };
                    // Only ids as the phone page makes them; anything else is
                    // treated as no id.
                    let device_id =
                        device_id.filter(|d| ultragecko_server::queue::valid_device_id(d));
                    let identity = device_id.clone().unwrap_or_else(|| format!("name:{name}"));
                    if !self.admit_device(remote.ip(), &identity) {
                        tracing::warn!(mic_id, %remote, "mic refused: too many different phones");
                        let _ = send_timed(
                            &mut tx,
                            close(close_code::POLICY, "too many phones"),
                            send_timeout,
                        )
                        .await;
                        break;
                    }
                    let mic = MicInfo {
                        mic_id,
                        name,
                        user_agent: clean_text(&user_agent, self.limits.max_user_agent_chars),
                        sample_rate: if sample_rate.is_finite() && sample_rate > 0.0 {
                            sample_rate
                        } else {
                            0.0
                        },
                        remote_addr: remote.to_string(),
                        device_id,
                        gecko,
                        rtt_ms: None,
                        offset_ms: None,
                    };
                    tracing::info!(mic_id, name = %mic.name, sample_rate, "mic hello");
                    self.lock_mics().insert(mic_id, mic.clone());
                    said_hello = true;
                    self.publish(&ServerToHost::MicConnected { mic });
                }
                MicToServer::Gecko { gecko: Some(gecko) } => {
                    let mic = self.lock_mics().get_mut(&mic_id).map(|mic| {
                        mic.gecko = Some(gecko);
                        mic.clone()
                    });
                    if let Some(mic) = mic {
                        self.publish(&ServerToHost::MicConnected { mic });
                    }
                }
                MicToServer::Gecko { gecko: None } => {}
                MicToServer::Sync { rtt_ms, offset_ms } => {
                    if !(rtt_ms.is_finite() && offset_ms.is_finite()) {
                        continue;
                    }
                    if let Some(mic) = self.lock_mics().get_mut(&mic_id) {
                        mic.rtt_ms = Some(rtt_ms);
                        mic.offset_ms = Some(offset_ms);
                    }
                    if said_hello {
                        self.publish(&ServerToHost::MicSync {
                            mic_id,
                            rtt_ms,
                            offset_ms,
                        });
                    }
                }
                MicToServer::Active { active } => {
                    if said_hello {
                        self.publish(&ServerToHost::MicActive { mic_id, active });
                    }
                }
                MicToServer::Frames { frames } => {
                    let frames = clean_frames(frames, self.limits.max_frames_per_batch);
                    if said_hello && !frames.is_empty() {
                        self.publish(&ServerToHost::MicFrames {
                            mic_id,
                            server_rx_ms: received,
                            frames,
                        });
                    }
                }
            }
        }

        tracing::info!(mic_id, "mic disconnected");
        if self.lock_mics().remove(&mic_id).is_some() {
            self.publish(&ServerToHost::MicDisconnected { mic_id });
        }
    }

    pub async fn handle_host(self: Arc<Self>, socket: WebSocket) {
        // Subscribe before taking the snapshot so no event falls in between.
        let mut events = self.events.subscribe();
        let snapshot = ServerToHost::Snapshot {
            phone_url: self.phone_url.clone(),
            host_time_ms: self.now_ms(),
            mics: self.lock_mics().values().cloned().collect(),
        };
        let (mut tx, mut rx) = socket.split();
        let send_timeout = self.limits.send_timeout;
        // Pongs are produced by the reader and merged into the writer.
        let (pong_tx, mut pong_rx) = mpsc::channel::<Utf8Bytes>(16);

        if !send_timed(&mut tx, Message::Text(to_text(&snapshot)), send_timeout).await {
            return;
        }

        let relay = self.clone();
        let reader = tokio::spawn(async move {
            let mut bad_log = LogLimit::default();
            while let Some(Ok(msg)) = rx.next().await {
                let received = relay.now_ms();
                match msg {
                    Message::Text(text) => match serde_json::from_str::<HostToServer>(&text) {
                        Ok(HostToServer::Ping { id, t0 }) => {
                            let pong = ServerToHost::Pong {
                                id,
                                t0,
                                t1: received,
                                t2: relay.now_ms(),
                            };
                            // A full queue means the writer is stuck; skip.
                            if let Err(mpsc::error::TrySendError::Closed(_)) =
                                pong_tx.try_send(to_text(&pong))
                            {
                                break;
                            }
                        }
                        Err(e) => {
                            if let Some(suppressed) = bad_log.hit() {
                                tracing::warn!(suppressed, "bad host message: {e}");
                            }
                        }
                    },
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        });

        let mut lag_log = LogLimit::default();
        loop {
            let text = tokio::select! {
                ev = events.recv() => match ev {
                    Ok(t) => t,
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        if let Some(suppressed) = lag_log.hit() {
                            tracing::warn!(suppressed, "host subscriber lagged, dropped {n} events");
                        }
                        continue;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                pong = pong_rx.recv() => match pong {
                    Some(t) => t,
                    None => break, // reader finished: socket closed
                },
            };
            if !send_timed(&mut tx, Message::Text(text), send_timeout).await {
                break;
            }
        }
        reader.abort();
    }
}

fn close(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}

/// Sends one message; `false` if the socket failed or the peer did not take
/// it in time.
async fn send_timed<S>(tx: &mut S, msg: Message, timeout: Duration) -> bool
where
    S: Sink<Message> + Unpin,
{
    matches!(
        tokio::time::timeout(timeout, tx.send(msg)).await,
        Ok(Ok(()))
    )
}

/// Drops control and invisible formatting characters, collapses whitespace
/// and keeps at most `max` characters.
fn clean_text(raw: &str, max: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control() && !ultragecko_server::queue::is_format_char(*c))
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max)
        .collect()
}

/// Keeps the newest `max` frames, drops frames without a usable time and
/// clamps values to their documented ranges.
fn clean_frames(mut frames: Vec<PitchFrame>, max: usize) -> Vec<PitchFrame> {
    if frames.len() > max {
        frames.drain(..frames.len() - max);
    }
    frames.retain(|f| f.t_host_ms.is_finite());
    for f in &mut frames {
        f.midi = f
            .midi
            .filter(|m| m.is_finite() && (0.0..=160.0).contains(m));
        f.level = if f.level.is_finite() {
            f.level.clamp(0.0, 1.0)
        } else {
            0.0
        };
    }
    frames
}

struct TokenBucket {
    tokens: f64,
    rate: f64,
    burst: f64,
    at: Instant,
}

impl TokenBucket {
    fn new(rate: f64, burst: f64) -> Self {
        Self {
            tokens: burst,
            rate,
            burst,
            at: Instant::now(),
        }
    }

    fn take(&mut self) -> bool {
        let now = Instant::now();
        self.tokens =
            (self.tokens + now.duration_since(self.at).as_secs_f64() * self.rate).min(self.burst);
        self.at = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

/// Dropped messages in the current one-second window.
#[derive(Default)]
struct DropWindow {
    since: Option<Instant>,
    count: u32,
}

impl DropWindow {
    /// Counts one drop; `true` when the window's limit is exceeded.
    fn hit(&mut self, max: u32) -> bool {
        let now = Instant::now();
        match self.since {
            Some(s) if now.duration_since(s) < Duration::from_secs(1) => self.count += 1,
            _ => {
                self.since = Some(now);
                self.count = 1;
            }
        }
        self.count > max
    }
}

/// Lets one log line through per [`LOG_INTERVAL`] and counts the rest.
#[derive(Default)]
struct LogLimit {
    last: Option<Instant>,
    suppressed: u32,
}

impl LogLimit {
    /// `Some(suppressed since the last line)` if a line may be logged now.
    fn hit(&mut self) -> Option<u32> {
        let now = Instant::now();
        if self
            .last
            .is_some_and(|l| now.duration_since(l) < LOG_INTERVAL)
        {
            self.suppressed += 1;
            return None;
        }
        self.last = Some(now);
        Some(std::mem::take(&mut self.suppressed))
    }
}

fn to_text(msg: &impl Serialize) -> Utf8Bytes {
    serde_json::to_string(msg)
        .expect("protocol types always serialize")
        .into()
}

#[cfg(test)]
mod tests {
    use axum::{Router, extract::ConnectInfo, extract::State, routing::get};
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{Value, json};
    use tokio::net::TcpStream;
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message as WsMessage,
    };

    use super::*;

    type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

    /// A relay on a loopback port, with per-address limits applied to loopback.
    async fn serve(limits: Limits) -> (Arc<Relay>, SocketAddr) {
        let relay = Relay::with_limits(
            "https://192.0.2.1/mic".into(),
            Limits {
                limit_loopback: true,
                ..limits
            },
        );
        let app = Router::new()
            .route(
                "/ws/mic",
                get(
                    |State(r): State<Arc<Relay>>,
                     ConnectInfo(remote): ConnectInfo<SocketAddr>,
                     ws: WebSocketUpgrade| async move { r.mic_upgrade(ws, remote) },
                ),
            )
            .route(
                "/ws/host",
                get(
                    |State(r): State<Arc<Relay>>, ws: WebSocketUpgrade| async move {
                        r.host_upgrade(ws)
                    },
                ),
            )
            .with_state(Arc::clone(&relay));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        (relay, addr)
    }

    async fn connect(addr: SocketAddr, path: &str) -> Result<Client, String> {
        connect_async(format!("ws://{addr}{path}"))
            .await
            .map(|(c, _)| c)
            .map_err(|e| e.to_string())
    }

    /// Next text message as JSON, or `None` when the socket closed.
    async fn next_json(c: &mut Client) -> Option<Value> {
        loop {
            match tokio::time::timeout(Duration::from_secs(5), c.next()).await {
                Ok(Some(Ok(WsMessage::Text(t)))) => return serde_json::from_str(&t).ok(),
                Ok(Some(Ok(WsMessage::Close(_)) | Err(_)) | None) => return None,
                Ok(Some(Ok(_))) => continue,
                Err(_) => panic!("no message within 5 s"),
            }
        }
    }

    async fn send(c: &mut Client, v: Value) -> bool {
        c.send(WsMessage::Text(v.to_string().into())).await.is_ok()
    }

    fn hello(device: &str) -> Value {
        json!({"type": "hello", "name": "Anna", "user_agent": "test", "sample_rate": 48000,
               "device_id": device})
    }

    fn batch(t: f64, n: usize) -> Value {
        let frames: Vec<Value> = (0..n)
            .map(|i| json!({"t_host_ms": t + i as f64 * 10.0, "midi": 69.5, "level": 0.2}))
            .collect();
        json!({"type": "frames", "frames": frames})
    }

    /// A phone at its normal rate (5 frames every 50 ms = 100 frames/s, plus
    /// clock-sync pings) gets every frame through to the host.
    #[tokio::test]
    async fn normal_phone_is_unaffected() {
        let (_relay, addr) = serve(Limits::default()).await;
        let mut host = connect(addr, "/ws/host").await.unwrap();
        assert_eq!(next_json(&mut host).await.unwrap()["type"], "snapshot");
        let mut phone = connect(addr, "/ws/mic").await.unwrap();
        assert_eq!(next_json(&mut phone).await.unwrap()["type"], "welcome");
        assert!(send(&mut phone, hello("0123456789abcdef")).await);
        let connected = next_json(&mut host).await.unwrap();
        assert_eq!(connected["type"], "mic_connected");
        assert_eq!(connected["mic"]["device_id"], "0123456789abcdef");

        // 3 s: 60 batches, 300 frames, and a sync round of 8 pings.
        let mut tick = tokio::time::interval(Duration::from_millis(50));
        for i in 0..60 {
            tick.tick().await;
            assert!(send(&mut phone, batch(i as f64 * 50.0, 5)).await);
            if i % 20 == 0 {
                for id in 0..8 {
                    assert!(send(&mut phone, json!({"type": "ping", "id": id, "t0": 1.0})).await);
                }
            }
        }
        let mut frames = 0;
        while frames < 300 {
            let m = next_json(&mut host).await.expect("host stays connected");
            if m["type"] == "mic_frames" {
                frames += m["frames"].as_array().unwrap().len();
            }
        }
        assert_eq!(frames, 300);
        // The phone got its pongs and is still connected.
        let mut pongs = 0;
        while pongs < 24 {
            let m = next_json(&mut phone).await.expect("phone stays connected");
            if m["type"] == "pong" {
                pongs += 1;
            }
        }
    }

    #[tokio::test]
    async fn oversize_message_closes_the_connection() {
        let (relay, addr) = serve(Limits::default()).await;
        let mut phone = connect(addr, "/ws/mic").await.unwrap();
        next_json(&mut phone).await.unwrap();
        assert!(send(&mut phone, hello("0123456789abcdef")).await);
        let huge = json!({"type": "hello", "name": "x".repeat(64 * 1024), "user_agent": "",
                          "sample_rate": 48000});
        let _ = send(&mut phone, huge).await;
        assert!(next_json(&mut phone).await.is_none(), "socket must close");
        // The mic is gone from the registry once its task ends.
        for _ in 0..50 {
            if relay.lock_mics().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(relay.lock_mics().is_empty());
        assert_eq!(relay.lock_slots().connections, 0);
    }

    #[tokio::test]
    async fn oversized_fields_are_trimmed() {
        let (_relay, addr) = serve(Limits::default()).await;
        let mut host = connect(addr, "/ws/host").await.unwrap();
        next_json(&mut host).await.unwrap();
        let mut phone = connect(addr, "/ws/mic").await.unwrap();
        next_json(&mut phone).await.unwrap();
        assert!(
            send(
                &mut phone,
                json!({"type": "hello", "name": format!("  A\u{202e}{}", "n".repeat(100)),
                       "user_agent": "u".repeat(5000), "sample_rate": 48000,
                       "device_id": "bad id with spaces"})
            )
            .await
        );
        let m = next_json(&mut host).await.unwrap();
        let name = m["mic"]["name"].as_str().unwrap();
        assert_eq!(name.chars().count(), 24);
        assert!(name.starts_with("An"));
        assert_eq!(m["mic"]["user_agent"].as_str().unwrap().len(), 256);
        assert!(m["mic"]["device_id"].is_null());
        // A batch over the frame cap keeps the newest frames only.
        assert!(send(&mut phone, batch(0.0, 300)).await);
        let m = next_json(&mut host).await.unwrap();
        let frames = m["frames"].as_array().unwrap();
        assert_eq!(frames.len(), 256);
        assert_eq!(frames.last().unwrap()["t_host_ms"], 2990.0);
    }

    #[tokio::test]
    async fn a_phones_gecko_reaches_the_host_and_can_change() {
        let (_relay, addr) = serve(Limits::default()).await;
        let mut host = connect(addr, "/ws/host").await.unwrap();
        next_json(&mut host).await; // snapshot
        let mut phone = connect(addr, "/ws/mic").await.unwrap();
        next_json(&mut phone).await; // welcome
        let gecko = |color: &str| json!({"color": color, "pattern": "dots", "patternColor": "#ff6a14", "crest": true});
        // Before hello there is no phone to change.
        assert!(send(&mut phone, json!({"type": "gecko", "gecko": gecko("red")})).await);
        let mut hi = hello("0123456789abcdef");
        hi["gecko"] = gecko("blue");
        assert!(send(&mut phone, hi).await);
        let v = next_json(&mut host).await.unwrap();
        assert_eq!(
            (&v["type"], &v["mic"]["gecko"]),
            (&json!("mic_connected"), &gecko("blue"))
        );
        // Malformed ones change nothing.
        assert!(send(&mut phone, json!({"type": "gecko", "gecko": gecko("<b>")})).await);
        assert!(send(&mut phone, json!({"type": "gecko", "gecko": gecko("pink")})).await);
        let v = next_json(&mut host).await.unwrap();
        assert_eq!(
            (&v["mic"]["name"], &v["mic"]["gecko"]),
            (&json!("Anna"), &gecko("pink"))
        );
        // A host that connects later sees the new one.
        let mut later = connect(addr, "/ws/host").await.unwrap();
        assert_eq!(
            next_json(&mut later).await.unwrap()["mics"][0]["gecko"],
            gecko("pink")
        );
    }

    #[tokio::test]
    async fn switching_a_phone_off_and_on_reaches_the_host() {
        let (_relay, addr) = serve(Limits::default()).await;
        let mut host = connect(addr, "/ws/host").await.unwrap();
        next_json(&mut host).await.unwrap();
        let mut phone = connect(addr, "/ws/mic").await.unwrap();
        next_json(&mut phone).await.unwrap();
        // Ignored before hello: the host does not know the phone yet.
        assert!(send(&mut phone, json!({"type": "active", "active": false})).await);
        assert!(send(&mut phone, hello("0123456789abcdef")).await);
        let mic = next_json(&mut host).await.unwrap();
        assert_eq!(mic["type"], "mic_connected");
        for active in [false, true] {
            assert!(send(&mut phone, json!({"type": "active", "active": active})).await);
            let m = next_json(&mut host).await.unwrap();
            assert_eq!(
                m,
                json!({"type": "mic_active", "mic_id": mic["mic"]["mic_id"], "active": active})
            );
        }
    }

    #[tokio::test]
    async fn flood_is_throttled_then_closed() {
        let (_relay, addr) = serve(Limits::default()).await;
        let mut host = connect(addr, "/ws/host").await.unwrap();
        next_json(&mut host).await.unwrap();
        let mut phone = connect(addr, "/ws/mic").await.unwrap();
        next_json(&mut phone).await.unwrap();
        assert!(send(&mut phone, hello("0123456789abcdef")).await);
        assert_eq!(next_json(&mut host).await.unwrap()["type"], "mic_connected");
        // 2000 batches as fast as possible.
        let msg = batch(0.0, 1).to_string();
        for _ in 0..2000 {
            if phone
                .send(WsMessage::Text(msg.clone().into()))
                .await
                .is_err()
            {
                break;
            }
        }
        // The host sees at most about a burst's worth, then the disconnect.
        let mut relayed = 0;
        loop {
            let m = next_json(&mut host).await.unwrap();
            match m["type"].as_str().unwrap() {
                "mic_frames" => relayed += 1,
                "mic_disconnected" => break,
                t => panic!("unexpected {t}"),
            }
        }
        assert!(relayed <= 450, "relayed {relayed} of 2000 flood messages");
    }

    #[tokio::test]
    async fn connection_caps_hold() {
        let limits = Limits {
            max_mics: 5,
            max_mics_per_ip: 3,
            ..Limits::default()
        };
        let (relay, addr) = serve(limits).await;
        let mut open = Vec::new();
        for _ in 0..3 {
            open.push(connect(addr, "/ws/mic").await.unwrap());
        }
        // A fourth from the same address is refused before the upgrade.
        let err = connect(addr, "/ws/mic").await.unwrap_err();
        assert!(err.contains("503"), "{err}");
        // Closing one frees its slot.
        open.pop().unwrap().close(None).await.unwrap();
        let mut ok = false;
        for _ in 0..50 {
            if let Ok(c) = connect(addr, "/ws/mic").await {
                open.push(c);
                ok = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(ok, "slot not freed");
        // The total cap, from several addresses.
        let ip = |n: u8| IpAddr::from([192, 168, 1, n]);
        let a = relay.try_slot(ip(10)).unwrap();
        let _b = relay.try_slot(ip(11)).unwrap();
        assert!(relay.try_slot(ip(12)).is_none(), "total cap");
        drop(a);
        assert!(relay.try_slot(ip(12)).is_some());
    }

    #[tokio::test]
    async fn distinct_phone_ids_are_bounded() {
        let limits = Limits {
            max_devices: 4,
            max_devices_per_ip: 2,
            ..Limits::default()
        };
        let (relay, addr) = serve(limits).await;
        let ids = ["aaaaaaaa1", "aaaaaaaa2", "aaaaaaaa3"];
        for (i, id) in ids.iter().enumerate() {
            let mut phone = connect(addr, "/ws/mic").await.unwrap();
            next_json(&mut phone).await.unwrap();
            assert!(send(&mut phone, hello(id)).await);
            assert!(send(&mut phone, json!({"type": "ping", "id": 1, "t0": 0})).await);
            let reply = next_json(&mut phone).await;
            if i < 2 {
                assert_eq!(reply.unwrap()["type"], "pong", "{id} admitted");
            } else {
                assert!(reply.is_none(), "a third id from one address is refused");
            }
        }
        // A known id is always accepted again.
        let mut phone = connect(addr, "/ws/mic").await.unwrap();
        next_json(&mut phone).await.unwrap();
        assert!(send(&mut phone, hello(ids[0])).await);
        assert!(send(&mut phone, json!({"type": "ping", "id": 1, "t0": 0})).await);
        assert_eq!(next_json(&mut phone).await.unwrap()["type"], "pong");
        // The total cap across addresses.
        assert!(relay.admit_device(IpAddr::from([10, 0, 0, 1]), "x1"));
        assert!(relay.admit_device(IpAddr::from([10, 0, 0, 2]), "x2"));
        assert!(!relay.admit_device(IpAddr::from([10, 0, 0, 3]), "x3"));
    }

    #[tokio::test]
    async fn bad_messages_are_ignored() {
        let (_relay, addr) = serve(Limits::default()).await;
        let mut phone = connect(addr, "/ws/mic").await.unwrap();
        next_json(&mut phone).await.unwrap();
        for _ in 0..50 {
            phone
                .send(WsMessage::Text("not json".into()))
                .await
                .unwrap();
        }
        assert!(send(&mut phone, json!({"type": "ping", "id": 7, "t0": 0})).await);
        assert_eq!(next_json(&mut phone).await.unwrap()["id"], 7);
    }
}
