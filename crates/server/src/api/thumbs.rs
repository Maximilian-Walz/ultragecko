//! Cover thumbnails: `GET …/songs/{id}/cover?w=<px>`.
//!
//! Library covers are often 600–2000 px PNGs of 0.5–7 MB, while song select
//! draws them in tiles about 240 px wide. Decoding the originals cost the
//! game ~100 MiB of bitmaps per screen and visible frame drops while
//! scrolling, so covers are scaled down once and cached in the data
//! directory (never in the library):
//!
//! - The requested width is rounded up to one of [`SIZES`]; the short side of
//!   the thumbnail gets that many pixels (tiles crop to a square). Wider
//!   requests, images that are already small enough, formats this module
//!   cannot decode and any decoding error get the original file.
//! - Thumbnails keep the source's EXIF orientation (applied) and ICC profile.
//!   Opaque images become JPEG (quality 88), images with transparency PNG.
//! - The cache key is a hash of the source's path, size, mtime and the width,
//!   so a changed cover gets a new thumbnail. Files are written to a temporary
//!   name and renamed, so concurrent requests are safe.

use std::{
    fs::File,
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::UNIX_EPOCH,
};

use anyhow::Context;
use image::{
    DynamicImage, ImageDecoder, ImageEncoder, ImageReader,
    codecs::{
        jpeg::JpegEncoder,
        png::{CompressionType, FilterType, PngEncoder},
    },
};
use sha2::{Digest, Sha256};

/// Thumbnail widths (px of the short side); larger requests get the original.
pub const SIZES: [u32; 6] = [128, 256, 384, 512, 768, 1024];
/// Bump when the output of [`make`] changes, so old cache entries are not used.
const VERSION: u32 = 1;
const JPEG_QUALITY: u8 = 88;

/// The thumbnail width to use for a requested width, or `None` for the original.
pub fn snap(requested: u32) -> Option<u32> {
    SIZES.iter().copied().find(|&s| s >= requested.max(1))
}

/// A file to send for a cover request.
pub struct Served {
    pub path: PathBuf,
    pub content_type: String,
}

/// The cached thumbnail of `src` for `width`, creating it if needed. Falls
/// back to the original (`src`, `content_type`) when a thumbnail would not be
/// smaller or cannot be made. Blocking; call it on the blocking pool.
pub fn cover(src: &Path, content_type: &str, width: u32, cache_dir: &Path) -> Served {
    lookup_or_make(src, content_type, width, cache_dir).0
}

/// Makes the thumbnail of `src` for `width` if it is not cached yet (the
/// background pass after a scan). `true` if work was done now.
pub fn ensure(src: &Path, content_type: &str, width: u32, cache_dir: &Path) -> bool {
    lookup_or_make(src, content_type, width, cache_dir).1
}

/// [`cover`], and whether the thumbnail (or the "keep the original" marker)
/// was made by this call.
fn lookup_or_make(src: &Path, content_type: &str, width: u32, cache_dir: &Path) -> (Served, bool) {
    let original = || Served {
        path: src.to_path_buf(),
        content_type: content_type.to_string(),
    };
    let Some(width) = snap(width) else {
        return (original(), false);
    };
    let Ok(meta) = std::fs::metadata(src) else {
        return (original(), false);
    };
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    let key = {
        let mut h = Sha256::new();
        h.update(format!(
            "v{VERSION}\0{}\0{}\0{mtime}\0{width}",
            src.display(),
            meta.len()
        ));
        hex::encode(&h.finalize()[..16])
    };
    for (ext, ct) in [("jpg", "image/jpeg"), ("png", "image/png")] {
        let p = cache_dir.join(format!("{key}.{ext}"));
        if p.is_file() {
            return (
                Served {
                    path: p,
                    content_type: ct.into(),
                },
                false,
            );
        }
    }
    // An empty marker: this source is served as is (small, or not decodable).
    let keep = cache_dir.join(format!("{key}.orig"));
    if keep.is_file() {
        return (original(), false);
    }
    let served = match make(src, width, cache_dir, &key) {
        Ok(Some(served)) => served,
        Ok(None) => {
            let _ = std::fs::create_dir_all(cache_dir).and_then(|()| File::create(&keep));
            original()
        }
        Err(e) => {
            tracing::debug!(path = %src.display(), "cover thumbnail failed: {e:#}");
            let _ = std::fs::create_dir_all(cache_dir).and_then(|()| File::create(&keep));
            original()
        }
    };
    (served, true)
}

/// Decodes, scales and writes one thumbnail. `Ok(None)`: the original is
/// small enough already.
fn make(src: &Path, width: u32, cache_dir: &Path, key: &str) -> anyhow::Result<Option<Served>> {
    let mut decoder = ImageReader::open(src)?
        .with_guessed_format()?
        .into_decoder()?;
    let (w0, h0) = decoder.dimensions();
    if w0.min(h0) <= width {
        return Ok(None);
    }
    let icc = decoder.icc_profile().ok().flatten();
    let orientation = decoder.orientation()?;
    let mut img = DynamicImage::from_decoder(decoder)?;
    img.apply_orientation(orientation);
    let (w, h) = (img.width(), img.height());
    let scale = f64::from(width) / f64::from(w.min(h));
    let (nw, nh) = (
        ((f64::from(w) * scale).round() as u32).max(1),
        ((f64::from(h) * scale).round() as u32).max(1),
    );
    let thumb = img.thumbnail_exact(nw, nh);
    let transparent = thumb.color().has_alpha() && thumb.to_rgba8().pixels().any(|p| p.0[3] < 255);
    std::fs::create_dir_all(cache_dir)
        .with_context(|| format!("create {}", cache_dir.display()))?;
    let (ext, content_type) = if transparent {
        ("png", "image/png")
    } else {
        ("jpg", "image/jpeg")
    };
    // Unique per call: a request and the background pass may make the same
    // thumbnail at the same time; the last rename wins with identical bytes.
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = cache_dir.join(format!(".{key}.{}.{seq}.tmp", std::process::id()));
    let result = (|| -> anyhow::Result<()> {
        let mut out = BufWriter::new(File::create(&tmp)?);
        if transparent {
            let rgba = thumb.to_rgba8();
            let mut enc =
                PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Adaptive);
            if let Some(icc) = icc {
                let _ = enc.set_icc_profile(icc);
            }
            enc.write_image(&rgba, nw, nh, image::ExtendedColorType::Rgba8)?;
        } else {
            let rgb = thumb.to_rgb8();
            let mut enc = JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY);
            if let Some(icc) = icc {
                let _ = enc.set_icc_profile(icc);
            }
            enc.write_image(&rgb, nw, nh, image::ExtendedColorType::Rgb8)?;
        }
        out.flush()?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    let path = cache_dir.join(format!("{key}.{ext}"));
    crate::fsutil::rename_replacing(&tmp, &path)?;
    Ok(Some(Served {
        path,
        content_type: content_type.into(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage, Rgba, RgbaImage};

    #[test]
    fn sizes_snap_up() {
        assert_eq!(snap(0), Some(128));
        assert_eq!(snap(237), Some(256));
        assert_eq!(snap(256), Some(256));
        assert_eq!(snap(1024), Some(1024));
        assert_eq!(snap(1025), None);
    }

    #[test]
    fn makes_and_reuses_thumbnails() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        // Opaque 1000x600 PNG -> JPEG with a 256 px short side.
        let src = tmp.path().join("cover.png");
        RgbImage::from_fn(1000, 600, |x, y| {
            Rgb([(x % 256) as u8, (y % 256) as u8, 90])
        })
        .save(&src)
        .unwrap();
        let t = cover(&src, "image/png", 237, &cache);
        assert_eq!(t.content_type, "image/jpeg");
        assert!(t.path.starts_with(&cache));
        let img = image::open(&t.path).unwrap();
        assert_eq!((img.width(), img.height()), (427, 256));
        let again = cover(&src, "image/png", 250, &cache);
        assert_eq!(again.path, t.path);
        // A changed source gets a new thumbnail.
        std::thread::sleep(std::time::Duration::from_millis(20));
        RgbImage::from_pixel(1000, 1000, Rgb([1, 2, 3]))
            .save(&src)
            .unwrap();
        assert_ne!(cover(&src, "image/png", 250, &cache).path, t.path);

        // Transparency stays: PNG.
        let alpha = tmp.path().join("alpha.png");
        RgbaImage::from_fn(800, 800, |x, _| {
            Rgba([200, 10, 10, if x < 400 { 0 } else { 255 }])
        })
        .save(&alpha)
        .unwrap();
        let t = cover(&alpha, "image/png", 128, &cache);
        assert_eq!(t.content_type, "image/png");
        assert_eq!(image::open(&t.path).unwrap().width(), 128);

        // Small images, big requests and undecodable files: the original.
        let small = tmp.path().join("small.png");
        RgbImage::new(200, 200).save(&small).unwrap();
        assert_eq!(cover(&small, "image/png", 256, &cache).path, small);
        assert_eq!(cover(&src, "image/png", 2000, &cache).path, src);
        let junk = tmp.path().join("junk.jpg");
        std::fs::write(&junk, b"not an image").unwrap();
        let t = cover(&junk, "image/jpeg", 256, &cache);
        assert_eq!(
            (t.path, t.content_type.as_str()),
            (junk.clone(), "image/jpeg")
        );
        assert!(!cache.join("junk.jpg").exists());
    }
}
