//! The line-up of the next song: who joined to sing it.
//!
//! The game UI opens it for a song with the players who may join (every player
//! is a microphone), players take one of the [`PLACES`] on their phone or in
//! the game, and the game UI starts the song with them. It lives here rather
//! than in the game UI so that two phones can never take the same place. Not
//! persisted: it ends when the song starts or the game UI closes it.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::{QResult, QueueError, QueueSong};
use axum::http::StatusCode;

/// Singers of one song at most.
pub const PLACES: usize = 9;
/// Players the game UI may report.
pub const MAX_PLAYERS: usize = 64;
/// Longest player name kept, in characters.
const NAME_MAX: usize = 32;
/// Longest mic key, in bytes: a local input's contains the device's name.
const KEY_MAX_LEN: usize = 512;

/// A player who may join, as reported by the game UI.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineupPlayer {
    /// The game's mic key (`phone:<device id>` for phones).
    pub mic_key: String,
    pub name: String,
    /// The microphone is there now.
    pub connected: bool,
    /// Sings every song: joins by itself, as this gecko (0-based).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<u8>,
}

#[derive(Clone, Debug)]
pub(super) struct Lineup {
    pub id: u64,
    pub song: QueueSong,
    /// The queue entry it is for; `None`: a song picked in the game.
    pub entry_id: Option<u64>,
    players: Vec<LineupPlayer>,
    /// The singer of each place (gecko). Someone leaving does not move the others.
    places: [Option<LineupPlayer>; PLACES],
    /// Mic key of the guest who queued the song: joins by itself, once.
    adder: Option<String>,
    /// The player who joined that way and has not said yet that they are there.
    waiting: Option<String>,
    /// Names of a duet's voices, in order; empty: a solo song.
    voices: Vec<String>,
    /// The voice (0-based) each player chose, by mic key.
    parts: HashMap<String, u8>,
}

/// The line-up as one client sees it.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LineupView {
    /// A guest names it when joining, so a late tap never joins the next song.
    pub id: u64,
    pub song: QueueSong,
    pub entry_id: Option<u64>,
    /// Always [`PLACES`] places, in gecko order; `null`: free.
    pub places: Vec<Option<PlaceView>>,
    /// The places (0-based, in order) to show: the taken ones and as many free
    /// ones as connected players could still take.
    #[serde(default)]
    pub slots: Vec<usize>,
    /// Nobody else can join now: every place is taken, or every connected
    /// player has joined.
    pub full: bool,
    /// For guests: the game counts their phone as a connected player.
    pub can_join: bool,
    /// A duet's voices to choose from; empty for a solo song.
    #[serde(default)]
    pub voices: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlaceView {
    pub name: String,
    pub connected: bool,
    /// Taken by the viewing guest's phone.
    pub mine: bool,
    /// In because they queued the song; they have not said yet that they are
    /// there.
    #[serde(default)]
    pub waiting: bool,
    /// The duet voice they chose (0-based).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part: Option<u8>,
    /// For the game UI only: phones never learn each other's ids.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mic_key: Option<String>,
}

pub(super) fn check_players(players: &mut [LineupPlayer]) -> QResult<()> {
    if players.len() > MAX_PLAYERS {
        return Err(QueueError::bad_request("too many players"));
    }
    for p in players {
        if p.mic_key.is_empty() || p.mic_key.len() > KEY_MAX_LEN {
            return Err(QueueError::bad_request("invalid mic_key"));
        }
        if p.place.is_some_and(|i| usize::from(i) >= PLACES) {
            return Err(QueueError::bad_request("invalid place"));
        }
        p.name = p.name.chars().take(NAME_MAX).collect();
    }
    Ok(())
}

impl Lineup {
    pub fn new(
        id: u64,
        song: QueueSong,
        entry_id: Option<u64>,
        adder: Option<String>,
        voices: Vec<String>,
        players: Vec<LineupPlayer>,
    ) -> Self {
        let mut lineup = Self {
            id,
            song,
            entry_id,
            players: Vec::new(),
            places: Default::default(),
            adder,
            waiting: None,
            voices,
            parts: HashMap::new(),
        };
        lineup.set_players(players);
        lineup
    }

    pub fn is_for(&self, song_id: &str, entry_id: Option<u64>) -> bool {
        self.song.id == song_id && self.entry_id == entry_id
    }

    /// The players as they are now. A singer whose microphone went away keeps
    /// the place (a phone reconnects); one who is no player any more loses it.
    /// Players who sing every song, and the one who queued it, join once they
    /// are there; taken out for this song, they stay out.
    /// Returns whether anything changed.
    pub fn set_players(&mut self, players: Vec<LineupPlayer>) -> bool {
        if self.players == players {
            return false;
        }
        for place in &mut self.places {
            if let Some(p) = place {
                // A phone the game forgot after a long absence is not listed.
                *place = players.iter().find(|n| n.mic_key == p.mic_key).cloned();
            }
        }
        let old = std::mem::replace(&mut self.players, players);
        let arrived: Vec<String> = self
            .players
            .iter()
            .filter(|p| p.connected && p.place.is_some())
            .filter(|p| {
                !old.iter()
                    .any(|o| o.mic_key == p.mic_key && o.connected && o.place.is_some())
            })
            .map(|p| p.mic_key.clone())
            .collect();
        for key in arrived {
            // Every place is taken: this song goes without.
            let _ = self.join(&key);
        }
        // Only once: who leaves stays out.
        let here = |key: &mut String| {
            let mut players = self.players.iter();
            players.any(|p| p.connected && p.mic_key == *key)
        };
        if let Some(key) = self.adder.take_if(here)
            && self.place_of(&key).is_none()
            && self.join(&key).is_ok()
        {
            self.waiting = Some(key);
        }
        true
    }

    fn place_of(&self, mic_key: &str) -> Option<usize> {
        self.places
            .iter()
            .position(|p| p.as_ref().is_some_and(|p| p.mic_key == mic_key))
    }

    /// The free places in the order they are given out: those kept for a player
    /// who sings every song (and is away or taken out) last.
    fn free(&self) -> Vec<usize> {
        let mut free: Vec<usize> = (0..PLACES).filter(|&i| self.places[i].is_none()).collect();
        free.sort_by_key(|&i| {
            self.players
                .iter()
                .any(|p| p.place.map(usize::from) == Some(i) && self.place_of(&p.mic_key).is_none())
        });
        free
    }

    /// The places to show, see [`LineupView::slots`].
    fn slots(&self) -> Vec<usize> {
        let mut slots: Vec<usize> = (0..PLACES).filter(|&i| self.places[i].is_some()).collect();
        let waiting = self
            .players
            .iter()
            .filter(|p| p.connected && self.place_of(&p.mic_key).is_none())
            .count();
        slots.extend(self.free().into_iter().take(waiting));
        slots.sort_unstable();
        slots
    }

    /// Takes the player's own place, or the first free one; joining again
    /// changes nothing.
    pub fn join(&mut self, mic_key: &str) -> QResult<()> {
        if self.place_of(mic_key).is_some() {
            return Ok(());
        }
        let player = self
            .players
            .iter()
            .find(|p| p.mic_key == mic_key && p.connected)
            .cloned()
            .ok_or_else(|| {
                QueueError::new(
                    StatusCode::CONFLICT,
                    "not_a_player",
                    "this microphone is not a connected player",
                )
            })?;
        let free = self.free();
        let i = player
            .place
            .map(usize::from)
            .filter(|i| free.contains(i))
            .or_else(|| free.first().copied())
            .ok_or_else(|| {
                QueueError::new(
                    StatusCode::CONFLICT,
                    "lineup_full",
                    "all places are taken for this song",
                )
            })?;
        self.places[i] = Some(player);
        Ok(())
    }

    pub fn check_part(&self, part: Option<u8>) -> QResult<()> {
        match part {
            Some(p) if usize::from(p) >= self.voices.len() => {
                Err(QueueError::bad_request("no such voice"))
            }
            _ => Ok(()),
        }
    }

    /// The player is there, and sings `part` of a duet (`None`: as before).
    pub fn confirm(&mut self, mic_key: &str, part: Option<u8>) {
        if let Some(p) = part {
            self.parts.insert(mic_key.to_string(), p);
        }
        self.waiting.take_if(|k| k == mic_key);
    }

    pub fn leave(&mut self, mic_key: &str) {
        if let Some(i) = self.place_of(mic_key) {
            self.places[i] = None;
        }
        self.adder.take_if(|k| k == mic_key);
        self.waiting.take_if(|k| k == mic_key);
    }

    pub fn full(&self) -> bool {
        let taken = self.places.iter().flatten().count();
        taken == PLACES
            || (taken > 0
                && self
                    .players
                    .iter()
                    .all(|p| !p.connected || self.place_of(&p.mic_key).is_some()))
    }

    /// `my_mic`: the viewing guest's mic key; `None`: not a phone.
    pub fn view(&self, my_mic: Option<&str>, host: bool) -> LineupView {
        LineupView {
            id: self.id,
            song: self.song.clone(),
            entry_id: self.entry_id,
            places: self
                .places
                .iter()
                .map(|p| {
                    p.as_ref().map(|p| PlaceView {
                        name: p.name.clone(),
                        connected: p.connected,
                        mine: my_mic == Some(p.mic_key.as_str()),
                        waiting: self.waiting.as_ref() == Some(&p.mic_key),
                        part: self.parts.get(&p.mic_key).copied(),
                        mic_key: host.then(|| p.mic_key.clone()),
                    })
                })
                .collect(),
            slots: self.slots(),
            full: self.full(),
            can_join: my_mic
                .is_some_and(|k| self.players.iter().any(|p| p.connected && p.mic_key == k)),
            voices: self.voices.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song() -> QueueSong {
        serde_json::from_value(serde_json::json!({
            "id": "s", "title": "T", "artist": "A", "year": null, "duet": false, "has_cover": false,
        }))
        .unwrap()
    }

    fn players(list: &[(&str, bool)]) -> Vec<LineupPlayer> {
        list.iter()
            .map(|(k, connected)| LineupPlayer {
                mic_key: (*k).into(),
                name: k.to_uppercase(),
                connected: *connected,
                place: None,
            })
            .collect()
    }

    fn lineup(list: &[(&str, bool)]) -> Lineup {
        Lineup::new(1, song(), None, None, Vec::new(), players(list))
    }

    /// The players `a`, `b`, … `h` and `i`: one for each place.
    const NINE: [&str; PLACES] = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];

    fn everyone() -> Vec<LineupPlayer> {
        players(&NINE.map(|k| (k, true)))
    }

    /// Who has the first four places.
    fn keys(l: &Lineup) -> Vec<Option<&str>> {
        l.places
            .iter()
            .take(4)
            .map(|p| p.as_ref().map(|p| p.mic_key.as_str()))
            .collect()
    }

    #[test]
    fn places_are_taken_in_order_and_kept_when_others_leave() {
        let mut l = lineup(&[
            ("a", true),
            ("b", true),
            ("c", true),
            ("d", true),
            ("e", true),
        ]);
        for k in ["b", "a", "c", "b"] {
            l.join(k).unwrap();
        }
        assert_eq!(keys(&l), [Some("b"), Some("a"), Some("c"), None]);
        l.leave("a");
        l.leave("a");
        assert_eq!(keys(&l), [Some("b"), None, Some("c"), None]);
        l.join("e").unwrap();
        l.join("d").unwrap();
        assert_eq!(keys(&l), [Some("b"), Some("e"), Some("c"), Some("d")]);
        let mut l = lineup(&NINE.map(|k| (k, true)));
        l.players.push(players(&[("x", true)]).remove(0));
        for k in NINE {
            l.join(k).unwrap();
        }
        assert_eq!(l.join("x").unwrap_err().code, "lineup_full");
    }

    #[test]
    fn only_connected_players_join() {
        let mut l = lineup(&[("a", false)]);
        assert_eq!(l.join("a").unwrap_err().code, "not_a_player");
        assert_eq!(l.join("x").unwrap_err().code, "not_a_player");
        assert!(!l.full(), "nobody joined, nobody connected");
    }

    #[test]
    fn full_when_every_place_is_taken_or_every_connected_player_joined() {
        let mut l = lineup(&[("a", true), ("b", true), ("c", false)]);
        l.join("a").unwrap();
        assert!(!l.full());
        l.join("b").unwrap();
        assert!(l.full(), "c is not connected");
        // Someone new connects: a place is free, so not full any more.
        assert!(l.set_players(players(&[("a", true), ("b", true), ("c", true)])));
        assert!(!l.full());
        l.join("c").unwrap();
        assert!(l.full());
        l.leave("b");
        assert!(!l.full());
        // The one who left disconnects.
        l.set_players(players(&[("a", true), ("b", false), ("c", true)]));
        assert!(l.full());
        // Every place taken: full however many are connected.
        let mut l = lineup(&NINE.map(|k| (k, true)));
        l.players.push(players(&[("x", true)]).remove(0));
        for k in NINE {
            assert!(!l.full());
            l.join(k).unwrap();
        }
        assert!(l.full());
    }

    #[test]
    fn a_singer_who_drops_out_keeps_the_place_one_who_is_no_player_loses_it() {
        let mut l = lineup(&[("a", true), ("b", true)]);
        l.join("a").unwrap();
        l.join("b").unwrap();
        l.set_players(players(&[("a", false), ("b", true)]));
        assert_eq!(keys(&l), [Some("a"), Some("b"), None, None]);
        assert!(!l.view(None, true).places[0].as_ref().unwrap().connected);
        l.set_players(players(&[("b", true)]));
        assert_eq!(keys(&l), [None, Some("b"), None, None]);
        assert!(!l.set_players(players(&[("b", true)])), "no change");
    }

    fn always(key: &str, connected: bool, place: u8) -> LineupPlayer {
        LineupPlayer {
            place: Some(place),
            ..players(&[(key, connected)]).remove(0)
        }
    }

    #[test]
    fn who_sings_every_song_joins_by_itself_in_the_same_place() {
        let mut list = players(&[("a", true), ("b", true)]);
        list.push(always("x", true, 0));
        list.push(always("y", false, 2));
        let mut l = Lineup::new(1, song(), None, None, Vec::new(), list.clone());
        assert_eq!(keys(&l), [Some("x"), None, None, None], "y is away");
        // y's place is given out last.
        l.join("a").unwrap();
        l.join("b").unwrap();
        assert_eq!(keys(&l), [Some("x"), Some("a"), None, Some("b")]);
        assert!(l.full());
        list[3].connected = true;
        l.set_players(list.clone());
        assert_eq!(keys(&l), [Some("x"), Some("a"), Some("y"), Some("b")]);
        // Taken out for this song: stays out while others come and go.
        l.leave("x");
        list[0].connected = false;
        l.set_players(list.clone());
        assert_eq!(keys(&l), [None, Some("a"), Some("y"), Some("b")]);
        l.join("x").unwrap();
        assert_eq!(keys(&l)[0], Some("x"));
    }

    #[test]
    fn a_kept_place_is_used_when_no_other_is_left() {
        let mut list = everyone();
        list.push(always("x", false, 1));
        let mut l = Lineup::new(1, song(), None, None, Vec::new(), list.clone());
        for k in NINE {
            l.join(k).unwrap();
        }
        assert_eq!(keys(&l), [Some("a"), Some("i"), Some("b"), Some("c")]);
        list[9].connected = true;
        l.set_players(list);
        assert_eq!(keys(&l)[1], Some("i"), "nobody is pushed out");
    }

    #[test]
    fn shows_as_many_places_as_players() {
        let slots = |l: &Lineup| l.view(None, true).slots;
        assert_eq!(slots(&lineup(&[("a", false)])), [0usize; 0]);
        let mut l = lineup(&[("a", true), ("b", true), ("c", false)]);
        assert_eq!(slots(&l), [0, 1]);
        l.join("a").unwrap();
        l.join("b").unwrap();
        l.leave("a");
        assert_eq!(slots(&l), [0, 1]);
        l.set_players(players(&[("a", true), ("b", false), ("c", true)]));
        assert_eq!(slots(&l), [0, 1, 2], "b keeps the place");
        let l = Lineup::new(
            1,
            song(),
            None,
            None,
            Vec::new(),
            vec![always("x", true, 3), players(&[("a", true)]).remove(0)],
        );
        assert_eq!(slots(&l), [0, 3]);
        let mut ten = everyone();
        ten.push(players(&[("x", true)]).remove(0));
        let l = Lineup::new(1, song(), None, None, Vec::new(), ten);
        assert_eq!(slots(&l), (0..PLACES).collect::<Vec<_>>());
    }

    #[test]
    fn mic_keys_are_for_the_game_only() {
        let mut l = lineup(&[("phone:x", true), ("phone:y", true)]);
        l.join("phone:x").unwrap();
        let x = l.view(Some("phone:x"), false);
        let y = l.view(Some("phone:y"), false);
        assert!(x.places[0].as_ref().unwrap().mine && !y.places[0].as_ref().unwrap().mine);
        assert!(x.can_join && y.can_join && !l.view(Some("phone:z"), false).can_join);
        assert!(!serde_json::to_string(&y).unwrap().contains("phone:"));
        let host = l.view(None, true);
        assert_eq!(
            host.places[0].as_ref().unwrap().mic_key.as_deref(),
            Some("phone:x")
        );
    }
}
