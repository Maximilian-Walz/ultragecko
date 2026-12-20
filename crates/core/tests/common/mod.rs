#![allow(dead_code)]

use std::path::PathBuf;

pub fn songs_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testdata/songs")
}

pub fn fixture(name: &str) -> Vec<u8> {
    let path = songs_dir().join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()))
}

/// Fixtures modelled on problems found in real libraries. Kept out of
/// `testdata/songs` because the server's tests import that whole folder.
pub fn tolerance_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testdata/songs-tolerance")
}

pub fn tolerance_fixture(name: &str) -> Vec<u8> {
    let path = tolerance_dir().join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()))
}

/// All `.txt` fixtures of both folders, sorted by name.
pub fn all_fixtures() -> Vec<(String, Vec<u8>)> {
    let mut out = txt_files(songs_dir());
    assert!(out.len() >= 10, "fixtures missing");
    let tolerance = txt_files(tolerance_dir());
    assert!(tolerance.len() >= 2, "tolerance fixtures missing");
    out.extend(tolerance);
    out.sort();
    out
}

fn txt_files(dir: PathBuf) -> Vec<(String, Vec<u8>)> {
    let mut out: Vec<_> = std::fs::read_dir(dir)
        .expect("fixture folder exists")
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "txt"))
        .map(|p| {
            (
                p.file_name().unwrap().to_string_lossy().into_owned(),
                std::fs::read(&p).unwrap(),
            )
        })
        .collect();
    out.sort();
    out
}
