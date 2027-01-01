//! Songs guests asked for that are not in the library: a wish list for the
//! host, kept with the queue (`queue.json`) until the host ticks a song off or
//! it is in the library.

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use super::{QResult, QueueError, is_format_char};

/// Requests kept at most.
pub const MAX_REQUESTS: usize = 200;
/// Open requests of one guest at most.
pub const MAX_PER_GUEST: usize = 10;
/// Longest title or artist, in characters.
pub const TEXT_MAX_CHARS: usize = 80;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Request {
    pub id: u64,
    pub title: String,
    /// May be empty.
    pub artist: String,
    /// Name of the guest who asked first.
    pub added_by: String,
    /// Device ids of everyone who asked.
    pub devices: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RequestView {
    pub id: u64,
    pub title: String,
    pub artist: String,
    pub added_by: String,
    /// How many guests asked for it.
    pub count: usize,
    /// The guest viewing it did.
    pub mine: bool,
}

/// Lower case, letters and digits only, single spaces.
fn key(s: &str) -> String {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Whether a request is for the song `title` by `artist` (a request without
/// an artist is for any).
pub fn same_song(request: (&str, &str), title: &str, artist: &str) -> bool {
    key(request.0) == key(title) && (key(request.1).is_empty() || key(request.1) == key(artist))
}

fn clean(s: &str) -> String {
    let s: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .filter(|c| !is_format_char(*c))
        .collect();
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn add(
    list: &mut Vec<Request>,
    id: u64,
    device: &str,
    name: &str,
    title: &str,
    artist: &str,
) -> QResult<()> {
    let (title, artist) = (clean(title), clean(artist));
    let long = |s: &str| s.chars().count() > TEXT_MAX_CHARS;
    if key(&title).is_empty() || long(&title) || long(&artist) {
        return Err(QueueError::bad_request(format!(
            "a title of 1 to {TEXT_MAX_CHARS} characters is required"
        )));
    }
    let refuse = |code, message: &str| Err(QueueError::new(StatusCode::CONFLICT, code, message));
    let asked = |r: &Request| r.devices.iter().any(|d| d == device);
    let same = list
        .iter()
        .position(|r| key(&r.title) == key(&title) && key(&r.artist) == key(&artist));
    if same.is_some_and(|i| asked(&list[i])) {
        return refuse("already_requested", "you already asked for this song");
    }
    if list.iter().filter(|r| asked(r)).count() >= MAX_PER_GUEST {
        return refuse("limit_reached", "you already asked for 10 songs");
    }
    if let Some(i) = same {
        list[i].devices.push(device.to_string());
        return Ok(());
    }
    if list.len() >= MAX_REQUESTS {
        return refuse("requests_full", "the list of requests is full");
    }
    list.push(Request {
        id,
        title,
        artist,
        added_by: name.to_string(),
        devices: vec![device.to_string()],
    });
    Ok(())
}

pub(super) fn view(list: &[Request], device: Option<&str>) -> Vec<RequestView> {
    let mut out: Vec<RequestView> = list
        .iter()
        .map(|r| RequestView {
            id: r.id,
            title: r.title.clone(),
            artist: r.artist.clone(),
            added_by: r.added_by.clone(),
            count: r.devices.len(),
            mine: device.is_some_and(|d| r.devices.iter().any(|x| x == d)),
        })
        .collect();
    out.sort_by_key(|r| std::cmp::Reverse(r.count));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_matches_however_it_was_typed() {
        assert!(same_song(("dont stop", ""), "Dont  Stop", "Kip"));
        assert!(same_song(("Slow-Blink", "mona"), "Slow Blink", "MONA"));
        assert!(!same_song(("Slow Blink", "Kip"), "Slow Blink", "Mona"));
        assert!(!same_song(("Slow", ""), "Slow Blink", "Mona"));
    }
}
