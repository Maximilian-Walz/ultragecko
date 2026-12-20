//! Byte-to-text decoding for song files.
//!
//! Modern files are UTF-8 (the specification forbids a BOM but readers may
//! ignore one). Legacy files are often Windows-1252 or Windows-1250, sometimes
//! announced by an `#ENCODING:` header. Decoding never fails: undecodable
//! input degrades to replacement characters or a single-byte code page.

use super::diagnostics::{Diagnostic, DiagnosticKind, Severity};

/// The encoding a song file was decoded from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TextEncoding {
    /// UTF-8 without byte order mark (the specified encoding).
    Utf8,
    /// UTF-8 with a leading byte order mark (tolerated).
    Utf8Bom,
    /// UTF-16 little endian with BOM (e.g. saved as "Unicode" by old Notepad).
    Utf16Le,
    /// UTF-16 big endian with BOM.
    Utf16Be,
    /// Windows-1252 (Western European); the default fallback for non-UTF-8 input.
    Windows1252,
    /// Windows-1250 (Central European), used when `#ENCODING:CP1250` is declared.
    Windows1250,
}

/// Result of [`decode`].
#[derive(Clone, Debug, PartialEq)]
pub struct Decoded {
    /// The decoded text (BOM removed).
    pub text: String,
    /// The encoding that was used.
    pub encoding: TextEncoding,
    /// Encoding-related diagnostics (without line numbers).
    pub diagnostics: Vec<Diagnostic>,
}

/// Bytes 0x80..=0x9F of Windows-1252. Undefined positions map to the C1
/// control with the same value, as Windows does.
const CP1252_80_9F: [char; 32] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}', '\u{008F}',
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
];

/// Bytes 0x80..=0xFF of Windows-1250. Undefined positions map to C1 controls.
const CP1250_80_FF: [char; 128] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0083}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{0088}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{015A}', '\u{0164}', '\u{017D}', '\u{0179}',
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{0098}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{015B}', '\u{0165}', '\u{017E}', '\u{017A}',
    '\u{00A0}', '\u{02C7}', '\u{02D8}', '\u{0141}', '\u{00A4}', '\u{0104}', '\u{00A6}', '\u{00A7}',
    '\u{00A8}', '\u{00A9}', '\u{015E}', '\u{00AB}', '\u{00AC}', '\u{00AD}', '\u{00AE}', '\u{017B}',
    '\u{00B0}', '\u{00B1}', '\u{02DB}', '\u{0142}', '\u{00B4}', '\u{00B5}', '\u{00B6}', '\u{00B7}',
    '\u{00B8}', '\u{0105}', '\u{015F}', '\u{00BB}', '\u{013D}', '\u{02DD}', '\u{013E}', '\u{017C}',
    '\u{0154}', '\u{00C1}', '\u{00C2}', '\u{0102}', '\u{00C4}', '\u{0139}', '\u{0106}', '\u{00C7}',
    '\u{010C}', '\u{00C9}', '\u{0118}', '\u{00CB}', '\u{011A}', '\u{00CD}', '\u{00CE}', '\u{010E}',
    '\u{0110}', '\u{0143}', '\u{0147}', '\u{00D3}', '\u{00D4}', '\u{0150}', '\u{00D6}', '\u{00D7}',
    '\u{0158}', '\u{016E}', '\u{00DA}', '\u{0170}', '\u{00DC}', '\u{00DD}', '\u{0162}', '\u{00DF}',
    '\u{0155}', '\u{00E1}', '\u{00E2}', '\u{0103}', '\u{00E4}', '\u{013A}', '\u{0107}', '\u{00E7}',
    '\u{010D}', '\u{00E9}', '\u{0119}', '\u{00EB}', '\u{011B}', '\u{00ED}', '\u{00EE}', '\u{010F}',
    '\u{0111}', '\u{0144}', '\u{0148}', '\u{00F3}', '\u{00F4}', '\u{0151}', '\u{00F6}', '\u{00F7}',
    '\u{0159}', '\u{016F}', '\u{00FA}', '\u{0171}', '\u{00FC}', '\u{00FD}', '\u{0163}', '\u{02D9}',
];

/// Decodes Windows-1252 bytes.
pub fn decode_windows_1252(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|&b| match b {
            0x80..=0x9F => CP1252_80_9F[usize::from(b - 0x80)],
            _ => char::from(b),
        })
        .collect()
}

/// Decodes Windows-1250 bytes.
pub fn decode_windows_1250(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|&b| {
            if b < 0x80 {
                char::from(b)
            } else {
                CP1250_80_FF[usize::from(b - 0x80)]
            }
        })
        .collect()
}

fn decode_utf16(bytes: &[u8], little_endian: bool) -> String {
    let (pairs, _odd_trailing_byte) = bytes.as_chunks::<2>();
    let units = pairs.iter().map(|&c| {
        if little_endian {
            u16::from_le_bytes(c)
        } else {
            u16::from_be_bytes(c)
        }
    });
    char::decode_utf16(units)
        .map(|r| r.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect()
}

/// Encoding declared by a legacy `#ENCODING:` header.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Declared {
    Utf8,
    Cp1252,
    Cp1250,
    Unknown,
}

/// Looks for `#ENCODING:` among the leading header lines of the raw bytes.
/// Header keys are ASCII, so this works before the encoding is known.
fn declared_encoding(bytes: &[u8]) -> Option<(Declared, String)> {
    for raw_line in bytes.split(|&b| b == b'\n' || b == b'\r') {
        let line = raw_line.trim_ascii();
        if line.is_empty() {
            continue;
        }
        if line[0] != b'#' {
            break; // body started
        }
        let rest = &line[1..];
        let Some(colon) = rest.iter().position(|&b| b == b':') else {
            continue;
        };
        if !rest[..colon].trim_ascii().eq_ignore_ascii_case(b"ENCODING") {
            continue;
        }
        let value = String::from_utf8_lossy(rest[colon + 1..].trim_ascii()).into_owned();
        let norm: String = value
            .chars()
            .filter(|c| !matches!(c, '-' | '_' | ' '))
            .collect::<String>()
            .to_ascii_uppercase();
        let declared = match norm.as_str() {
            "UTF8" => Declared::Utf8,
            "CP1252" | "WINDOWS1252" | "AUTO" | "LOCALE" | "ISO88591" | "LATIN1" => {
                Declared::Cp1252
            }
            "CP1250" | "WINDOWS1250" => Declared::Cp1250,
            _ => Declared::Unknown,
        };
        return Some((declared, value));
    }
    None
}

/// Decodes the raw bytes of a song file.
///
/// Order of precedence:
/// 1. A UTF-8 BOM (or UTF-16 BOM) decides the encoding.
/// 2. Input that is valid UTF-8 is UTF-8, even if `#ENCODING:` says otherwise
///    (such files were usually converted without updating the header).
/// 3. Otherwise `#ENCODING:CP1250` selects Windows-1250, `#ENCODING:UTF8`
///    selects lossy UTF-8, and everything else falls back to Windows-1252.
pub fn decode(bytes: &[u8]) -> Decoded {
    let mut diagnostics = Vec::new();
    let mut diag = |sev, msg: String| {
        diagnostics.push(Diagnostic::new(None, sev, DiagnosticKind::Encoding, msg));
    };

    if let Some(rest) = bytes.strip_prefix(b"\xEF\xBB\xBF") {
        let text = match std::str::from_utf8(rest) {
            Ok(s) => s.to_owned(),
            Err(_) => {
                diag(
                    Severity::Warning,
                    "file has a UTF-8 BOM but contains invalid UTF-8; invalid bytes were replaced"
                        .into(),
                );
                String::from_utf8_lossy(rest).into_owned()
            }
        };
        return Decoded {
            text,
            encoding: TextEncoding::Utf8Bom,
            diagnostics,
        };
    }
    if let Some(rest) = bytes.strip_prefix(b"\xFF\xFE") {
        diag(
            Severity::Warning,
            "file is UTF-16 (little endian); songs should be UTF-8".into(),
        );
        return Decoded {
            text: decode_utf16(rest, true),
            encoding: TextEncoding::Utf16Le,
            diagnostics,
        };
    }
    if let Some(rest) = bytes.strip_prefix(b"\xFE\xFF") {
        diag(
            Severity::Warning,
            "file is UTF-16 (big endian); songs should be UTF-8".into(),
        );
        return Decoded {
            text: decode_utf16(rest, false),
            encoding: TextEncoding::Utf16Be,
            diagnostics,
        };
    }

    let declared = declared_encoding(bytes);
    if let Ok(s) = std::str::from_utf8(bytes) {
        if let Some((d, raw)) = &declared
            && *d != Declared::Utf8
            && !s.is_ascii()
        {
            diag(
                Severity::Info,
                format!("#ENCODING:{raw} ignored because the file is valid UTF-8"),
            );
        }
        return Decoded {
            text: s.to_owned(),
            encoding: TextEncoding::Utf8,
            diagnostics,
        };
    }

    match declared {
        Some((Declared::Utf8, _)) => {
            diag(
                Severity::Warning,
                "file declares UTF-8 but contains invalid UTF-8; invalid bytes were replaced"
                    .into(),
            );
            Decoded {
                text: String::from_utf8_lossy(bytes).into_owned(),
                encoding: TextEncoding::Utf8,
                diagnostics,
            }
        }
        Some((Declared::Cp1250, _)) => {
            diag(
                Severity::Info,
                "decoded as Windows-1250 as declared by #ENCODING".into(),
            );
            Decoded {
                text: decode_windows_1250(bytes),
                encoding: TextEncoding::Windows1250,
                diagnostics,
            }
        }
        other => {
            if let Some((Declared::Unknown, raw)) = &other {
                diag(
                    Severity::Warning,
                    format!("unknown #ENCODING:{raw}; decoded as Windows-1252"),
                );
            } else {
                diag(
                    Severity::Info,
                    "file is not UTF-8; decoded as Windows-1252".into(),
                );
            }
            Decoded {
                text: decode_windows_1252(bytes),
                encoding: TextEncoding::Windows1252,
                diagnostics,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cp1252_umlauts_and_specials() {
        assert_eq!(
            decode_windows_1252(b"\xE4\xF6\xFC\xDF \x80 \x93x\x94"),
            "äöüß € \u{201C}x\u{201D}"
        );
    }

    #[test]
    fn cp1250_polish_and_czech() {
        assert_eq!(
            decode_windows_1250(b"\xB3\xB9\x9C\xE6 \xE8\xF8\x9E"),
            "łąść čřž"
        );
    }

    #[test]
    fn utf8_bom_is_stripped() {
        let d = decode(b"\xEF\xBB\xBF#TITLE:\xC3\xA4");
        assert_eq!(d.text, "#TITLE:ä");
        assert_eq!(d.encoding, TextEncoding::Utf8Bom);
    }

    #[test]
    fn invalid_utf8_falls_back_to_cp1252() {
        let d = decode(b"#TITLE:M\xFCller\n");
        assert_eq!(d.text, "#TITLE:Müller\n");
        assert_eq!(d.encoding, TextEncoding::Windows1252);
    }

    #[test]
    fn declared_cp1250_is_honoured() {
        let d = decode(b"#ENCODING:cp1250\n#TITLE:\xB3za\n: 0 1 0 x\n");
        assert_eq!(d.encoding, TextEncoding::Windows1250);
        assert!(d.text.contains("łza"));
    }

    #[test]
    fn valid_utf8_wins_over_declared_cp1252() {
        let d = decode("#ENCODING:CP1252\n#TITLE:ä\n".as_bytes());
        assert_eq!(d.encoding, TextEncoding::Utf8);
        assert!(d.text.contains('ä'));
        assert_eq!(d.diagnostics.len(), 1);
    }

    #[test]
    fn utf16_le() {
        let mut bytes = vec![0xFF, 0xFE];
        for u in "#TITLE:ä".encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        let d = decode(&bytes);
        assert_eq!(d.text, "#TITLE:ä");
    }
}
