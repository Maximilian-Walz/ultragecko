//! Songs somebody flagged because something is wrong with them (they end too
//! early, the lyrics are wrong, ...): a list for the host, kept with the queue
//! (`queue.json`) until the host ticks a song off. Nothing in the library
//! changes.

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use super::{QResult, QueueError, QueueSong, requests::clean};

/// Flagged songs kept at most.
pub const MAX_FLAGS: usize = 300;
/// Reports kept for one song at most.
pub const MAX_REPORTS: usize = 20;
/// Songs one guest can have flagged at a time.
pub const MAX_PER_GUEST: usize = 20;
/// Longest note, in characters.
pub const NOTE_MAX_CHARS: usize = 200;

/// What is wrong. The texts are in `web/pitch/src/queue.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    EndsEarly,
    Timing,
    Notes,
    Lyrics,
    Sound,
    Video,
}

/// What somebody says about a song.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Complaint {
    /// Missing: something else, or not said.
    #[serde(default)]
    pub reason: Option<Reason>,
    /// May be empty.
    #[serde(default)]
    pub note: String,
    /// Where in the song it was flagged.
    #[serde(default)]
    pub at_ms: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Report {
    /// The guest's device id; `None`: flagged on the computer.
    device: Option<String>,
    name: Option<String>,
    #[serde(default)]
    reason: Option<Reason>,
    #[serde(default)]
    note: String,
    #[serde(default)]
    at_ms: Option<u32>,
    flagged_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Flag {
    pub id: u64,
    pub song: QueueSong,
    reports: Vec<Report>,
}

/// A flagged song as the game sees it. Guests do not get the list.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FlagView {
    pub id: u64,
    pub song: QueueSong,
    /// Oldest first, at least one.
    pub reports: Vec<ReportView>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReportView {
    /// `None`: flagged on the computer.
    pub name: Option<String>,
    pub reason: Option<Reason>,
    pub note: String,
    pub at_ms: Option<u32>,
    /// Unix seconds.
    pub flagged_at: i64,
}

/// Who flags a song: device id and name of a guest, or the computer.
pub(super) type By<'a> = Option<(&'a str, &'a str)>;

/// Adds a report. The same person with the same reason replaces their note, and
/// saying what is wrong completes a report that did not say yet.
pub(super) fn add(
    list: &mut Vec<Flag>,
    id: u64,
    song: QueueSong,
    by: By,
    what: Complaint,
    now: i64,
) -> QResult<()> {
    let note = clean(&what.note);
    if note.chars().count() > NOTE_MAX_CHARS {
        return Err(QueueError::bad_request(format!(
            "a note can have up to {NOTE_MAX_CHARS} characters"
        )));
    }
    let refuse = |code, message: &str| Err(QueueError::new(StatusCode::CONFLICT, code, message));
    let device = by.map(|(d, _)| d.to_string());
    let mut report = Report {
        device: device.clone(),
        name: by.map(|(_, n)| n.to_string()),
        reason: what.reason,
        note,
        at_ms: what.at_ms,
        flagged_at: now,
    };
    let same = list.iter().position(|f| f.song.id == song.id);
    if let Some(i) = same {
        let reports = &mut list[i].reports;
        let bare = |r: &Report| r.reason.is_none() && r.note.is_empty();
        if !bare(&report)
            && let Some(j) = reports.iter().position(|r| r.device == device && bare(r))
        {
            // It was noticed there, not where the reason was chosen.
            let first = reports.remove(j);
            report.at_ms = first.at_ms.or(report.at_ms);
        }
        // On the computer several people flag: a different note is another report.
        let own = reports.iter().position(|r| {
            r.device == device
                && r.reason == report.reason
                && (device.is_some() || r.note.is_empty() || r.note == report.note)
        });
        if let Some(j) = own {
            // Flagged again without a note: what was written stays.
            let note = std::mem::take(&mut reports[j].note);
            reports[j] = report;
            if reports[j].note.is_empty() {
                reports[j].note = note;
            }
            return Ok(());
        }
        if reports.len() >= MAX_REPORTS {
            return refuse("already_flagged", "the host knows about this song already");
        }
    }
    if device.is_some() {
        let mine = |f: &&Flag| f.song.id != song.id && f.reports.iter().any(|r| r.device == device);
        if list.iter().filter(mine).count() >= MAX_PER_GUEST {
            return refuse("limit_reached", "you already flagged 20 songs");
        }
    }
    match same {
        Some(i) => list[i].reports.push(report),
        None if list.len() >= MAX_FLAGS => {
            return refuse("flags_full", "the list of flagged songs is full");
        }
        None => list.push(Flag {
            id,
            song,
            reports: vec![report],
        }),
    }
    Ok(())
}

/// Newest song first.
pub(super) fn view(list: &[Flag]) -> Vec<FlagView> {
    list.iter()
        .rev()
        .map(|f| FlagView {
            id: f.id,
            song: f.song.clone(),
            reports: f
                .reports
                .iter()
                .map(|r| ReportView {
                    name: r.name.clone(),
                    reason: r.reason,
                    note: r.note.clone(),
                    at_ms: r.at_ms,
                    flagged_at: r.flagged_at,
                })
                .collect(),
        })
        .collect()
}
