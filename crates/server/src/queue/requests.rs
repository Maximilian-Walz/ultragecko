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
/// Longest title, artist or note, in characters.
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
    /// What guests added ("duet", "the version from ..."): device id and text,
    /// at most one each.
    #[serde(default)]
    pub notes: Vec<(String, String)>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RequestView {
    pub id: u64,
    pub title: String,
    pub artist: String,
    pub added_by: String,
    /// How many guests asked for it.
    pub count: usize,
    /// What they added, each text once.
    pub notes: Vec<String>,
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

pub(super) fn clean(s: &str) -> String {
    let s: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .filter(|c| !is_format_char(*c))
        .collect();
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// What a guest asks for, as typed.
#[derive(Clone, Copy, Debug)]
pub struct Wish<'a> {
    pub title: &'a str,
    /// May be empty.
    pub artist: &'a str,
    /// Which version, or anything else the host should know; may be empty.
    pub note: &'a str,
}

/// Adds a request, or the guest to the one there is for the same song (and
/// their note: asking again with another note replaces it).
pub(super) fn add(
    list: &mut Vec<Request>,
    id: u64,
    device: &str,
    name: &str,
    wish: Wish,
) -> QResult<()> {
    let (title, artist, note) = (clean(wish.title), clean(wish.artist), clean(wish.note));
    let long = |s: &str| s.chars().count() > TEXT_MAX_CHARS;
    if long(&note) {
        return Err(QueueError::bad_request(format!(
            "a note can have up to {TEXT_MAX_CHARS} characters"
        )));
    }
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
    if let Some(r) = same.map(|i| &mut list[i])
        && asked(r)
    {
        let own = r.notes.iter().position(|(d, _)| d == device);
        if note.is_empty() || own.is_some_and(|i| r.notes[i].1 == note) {
            return refuse("already_requested", "you already asked for this song");
        }
        match own {
            Some(i) => r.notes[i].1 = note,
            None => r.notes.push((device.to_string(), note)),
        }
        return Ok(());
    }
    let notes = match note.is_empty() {
        true => Vec::new(),
        false => vec![(device.to_string(), note)],
    };
    if list.iter().filter(|r| asked(r)).count() >= MAX_PER_GUEST {
        return refuse("limit_reached", "you already asked for 10 songs");
    }
    if let Some(i) = same {
        list[i].devices.push(device.to_string());
        list[i].notes.extend(notes);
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
        notes,
    });
    Ok(())
}

/// Each note once, however it was typed.
fn distinct(notes: &[(String, String)]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (_, n) in notes {
        if !out
            .iter()
            .any(|o| o == n || (key(o) == key(n) && !key(n).is_empty()))
        {
            out.push(n.clone());
        }
    }
    out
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
            notes: distinct(&r.notes),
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

    #[test]
    fn notes_are_kept_per_guest_and_shown_once() {
        let mut list = Vec::new();
        let mut ask = |device: &str, title: &str, note: &str| {
            let wish = Wish {
                title,
                artist: "Mona",
                note,
            };
            add(&mut list, 1, device, "Anna", wish).map_err(|e| e.code)?;
            let v = view(&list, None);
            assert_eq!(v.len(), 1);
            Ok::<_, &str>((v[0].count, v[0].notes.join("|")))
        };
        assert_eq!(ask("a", "Slow Blink", ""), Ok((1, "".into())));
        assert_eq!(ask("a", "slow blink", " "), Err("already_requested"));
        // Asking again only adds the note.
        assert_eq!(ask("a", "slow blink", "duet"), Ok((1, "duet".into())));
        assert_eq!(ask("a", "slow blink", "duet"), Err("already_requested"));
        assert_eq!(ask("b", "Slow-Blink", "Duet!"), Ok((2, "duet".into())));
        assert_eq!(ask("c", "Slow Blink", "live"), Ok((3, "duet|live".into())));
        assert_eq!(
            ask("a", "Slow Blink", "solo"),
            Ok((3, "solo|Duet!|live".into()))
        );
        assert_eq!(ask("d", "Slow Blink", &"x".repeat(81)), Err("bad_request"));
    }
}
