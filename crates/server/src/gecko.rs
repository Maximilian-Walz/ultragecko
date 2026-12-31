//! The gecko a player looks like: chosen on the phone or in the game and drawn
//! there (`web/pitch/src/gecko/`, which owns the list of colours and patterns).
//! The server only passes it on, so it checks no more than that it is small and
//! well-formed.

use serde::{Deserialize, Deserializer, Serialize};

/// A player's look. The names of the fields are those of the pages'
/// `GeckoAvatar`, which is sent and stored as it is.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Gecko {
    pub color: String,
    pub pattern: String,
    /// `#rrggbb`.
    pub pattern_color: String,
    pub crest: bool,
}

impl Gecko {
    fn valid(&self) -> bool {
        let word =
            |s: &str| (1..=16).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase());
        let hex = |s: &str| {
            s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
        };
        word(&self.color) && word(&self.pattern) && hex(&self.pattern_color)
    }
}

/// For optional fields: anything that is no gecko counts as none, so it never
/// costs the message it came with.
pub fn lenient<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Gecko>, D::Error> {
    let raw = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value(raw).ok().filter(Gecko::valid))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Msg {
        #[serde(default, deserialize_with = "lenient")]
        gecko: Option<Gecko>,
    }

    fn read(json: &str) -> Option<Gecko> {
        serde_json::from_str::<Msg>(json).unwrap().gecko
    }

    #[test]
    fn a_gecko_is_passed_on_as_it_came_and_anything_else_dropped() {
        let ok = r##"{"color":"blue","pattern":"dots","patternColor":"#ff6a14","crest":true}"##;
        let g = read(&format!(r#"{{"gecko":{ok}}}"#)).unwrap();
        assert_eq!(serde_json::to_string(&g).unwrap(), ok);
        for bad in [
            "{}".to_string(),
            r#"{"gecko":null}"#.to_string(),
            r#"{"gecko":"blue"}"#.to_string(),
            format!(r#"{{"gecko":{}}}"#, ok.replace("blue", "<script>")),
            format!(r#"{{"gecko":{}}}"#, ok.replace("dots", &"x".repeat(17))),
            format!(r#"{{"gecko":{}}}"#, ok.replace("#ff6a14", "#ff6a1é")),
            format!(r#"{{"gecko":{}}}"#, ok.replace("true", "1")),
        ] {
            assert_eq!(read(&bad), None, "{bad}");
        }
    }
}
