//! WebSocket message types for phone microphones and host UIs.
//!
//! This module is the single source of truth for the wire format; the prose
//! version lives in `docs/mic-protocol.md`. Every message is one JSON text
//! frame with a `"type"` discriminator in `snake_case`.
//!
//! Endpoints:
//! - `/ws/mic` (HTTPS listener, also on the loopback HTTP listener): one
//!   connection per phone. Phone sends [`MicToServer`], receives
//!   [`ServerToMic`].
//! - `/ws/host` (loopback HTTP listener only): host UIs send [`HostToServer`]
//!   and receive [`ServerToHost`].
//!
//! Time: the server keeps a monotonic "host clock" in milliseconds since the
//! server process started (`f64`). Clients estimate their offset to it with
//! NTP-style `ping`/`pong` exchanges (take several, keep the one with the
//! lowest round trip) and send every pitch frame stamped in host-clock ms.

use serde::{Deserialize, Serialize};
use ultragecko_server::gecko::{self, Gecko};

/// Host-clock milliseconds since server start.
pub type HostMs = f64;

/// One pitch analysis frame as sent by a phone.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PitchFrame {
    /// When the sound was captured, in host-clock ms (centre of the analysis
    /// window, converted with the phone's latest clock-sync offset).
    pub t_host_ms: HostMs,
    /// Detected pitch as a fractional MIDI note (69.0 = A4 = 440 Hz), or
    /// `null` when unvoiced (silence, noise, unclear).
    pub midi: Option<f32>,
    /// RMS level of the analysis window, linear full scale (0..=1).
    pub level: f32,
}

/// Phone -> server on `/ws/mic`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MicToServer {
    /// First message after connecting (and again after a reconnect). Frames
    /// are ignored until it has been received.
    Hello {
        name: String,
        user_agent: String,
        /// AudioContext sample rate on the phone, Hz.
        sample_rate: f32,
        /// Random id the phone page keeps in its local storage, so a host can
        /// recognise the same phone after a reconnect or a server restart
        /// (and give it back its settings). Optional for older pages.
        #[serde(default)]
        device_id: Option<String>,
        /// The player's gecko; none from pages that do not send one, or if it is
        /// malformed (hosts then use the name's).
        #[serde(default, deserialize_with = "gecko::lenient")]
        gecko: Option<Gecko>,
    },
    /// The singer changed their gecko. Hosts get the phone's `mic_connected`
    /// again.
    Gecko {
        #[serde(default, deserialize_with = "gecko::lenient")]
        gecko: Option<Gecko>,
    },
    /// Clock-sync request. `t0` = client clock (ms) when sent.
    Ping { id: u32, t0: f64 },
    /// Result of the client's latest clock-sync round, for display on hosts.
    Sync {
        /// Round trip of the best (minimum-RTT) sample, ms.
        rtt_ms: f64,
        /// `host_clock - client_clock`, ms.
        offset_ms: f64,
    },
    /// Batch of frames (the phone sends one batch every ~50 ms).
    Frames { frames: Vec<PitchFrame> },
    /// The singer switched the phone's microphone on or off. It stays connected
    /// while off, but records and sends nothing. Hosts keep the setting (and
    /// may change it too); the phone reads it back from the queue view
    /// (`you.active`, see `docs/queue-api.md`).
    Active { active: bool },
}

/// Server -> phone on `/ws/mic`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerToMic {
    /// Sent immediately on connect.
    Welcome { mic_id: u32, host_time_ms: HostMs },
    /// Clock-sync reply. `t1` = host clock when the ping was received, `t2` =
    /// host clock when the pong was sent. With `t3` = client clock on receipt:
    /// `rtt = (t3 - t0) - (t2 - t1)`, `offset = ((t1 - t0) + (t2 - t3)) / 2`.
    Pong {
        id: u32,
        t0: f64,
        t1: HostMs,
        t2: HostMs,
    },
}

/// Host UI -> server on `/ws/host`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostToServer {
    /// Same clock sync as for phones, so the host UI can compare frame
    /// timestamps with "now".
    Ping { id: u32, t0: f64 },
}

/// A connected phone, as known to hosts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MicInfo {
    pub mic_id: u32,
    pub name: String,
    pub user_agent: String,
    pub sample_rate: f32,
    pub remote_addr: String,
    /// The phone's stable id from `hello`, if it sent one.
    pub device_id: Option<String>,
    /// The player's gecko, if the phone sent one.
    pub gecko: Option<Gecko>,
    /// Latest reported clock sync, if any.
    pub rtt_ms: Option<f64>,
    pub offset_ms: Option<f64>,
}

/// Server -> host UI on `/ws/host`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerToHost {
    /// Sent immediately on connect: the phone URL and all mics that already
    /// said hello. Events that race with it may repeat a mic; treat
    /// `mic_connected` as an upsert.
    Snapshot {
        phone_url: String,
        host_time_ms: HostMs,
        mics: Vec<MicInfo>,
    },
    MicConnected {
        mic: MicInfo,
    },
    MicSync {
        mic_id: u32,
        rtt_ms: f64,
        offset_ms: f64,
    },
    /// A relayed batch. `server_rx_ms` = host clock when the server received
    /// it, so `server_rx_ms - t_host_ms` is the frame age at the server.
    MicFrames {
        mic_id: u32,
        server_rx_ms: HostMs,
        frames: Vec<PitchFrame>,
    },
    /// The singer switched the phone's microphone on or off.
    MicActive {
        mic_id: u32,
        active: bool,
    },
    MicDisconnected {
        mic_id: u32,
    },
    Pong {
        id: u32,
        t0: f64,
        t1: HostMs,
        t2: HostMs,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_format() {
        let msg: MicToServer = serde_json::from_str(
            r#"{"type":"frames","frames":[{"t_host_ms":12.5,"midi":null,"level":0.01},
                {"t_host_ms":22.5,"midi":69.02,"level":0.2}]}"#,
        )
        .unwrap();
        let MicToServer::Frames { frames } = msg else {
            panic!()
        };
        assert_eq!(frames[0].midi, None);
        assert_eq!(frames[1].midi, Some(69.02));

        let json = serde_json::to_string(&ServerToMic::Pong {
            id: 3,
            t0: 1.0,
            t1: 2.0,
            t2: 2.5,
        })
        .unwrap();
        assert_eq!(json, r#"{"type":"pong","id":3,"t0":1.0,"t1":2.0,"t2":2.5}"#);

        let hello: MicToServer = serde_json::from_str(
            r#"{"type":"hello","name":"a","user_agent":"b","sample_rate":48000}"#,
        )
        .unwrap();
        assert!(matches!(
            hello,
            MicToServer::Hello {
                device_id: None,
                ..
            }
        ));
        let hello: MicToServer = serde_json::from_str(
            r#"{"type":"hello","name":"a","user_agent":"b","sample_rate":48000,"device_id":"d1"}"#,
        )
        .unwrap();
        assert!(matches!(hello, MicToServer::Hello { device_id: Some(ref d), .. } if d == "d1"));

        let json = serde_json::to_string(&ServerToHost::MicDisconnected { mic_id: 7 }).unwrap();
        assert_eq!(json, r#"{"type":"mic_disconnected","mic_id":7}"#);
    }
}
