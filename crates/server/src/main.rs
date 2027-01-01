//! `ultragecko` server binary.
//!
//! `ultragecko [serve]` (the default) runs the game backend:
//! - phones on the LAN act as karaoke microphones. They open
//!   `https://<lan-ip>:8443/mic`, run pitch detection locally and stream small
//!   timestamped pitch frames over a WebSocket; a host UI on this machine
//!   subscribes to them over plain HTTP on loopback;
//! - the song library API (`/api/v1`, see `docs/library-api.md`) is served on
//!   the same loopback listener, while the library is rescanned in the background;
//! - the game UI (`web/app`) is served at `/` on that listener, the mic debug
//!   page at `/debug/mics`;
//! - the party song queue (`docs/queue-api.md`): phones browse the library and
//!   queue songs through `/guest/v1` on the HTTPS listener, the game UI
//!   manages the queue through `/api/v1/queue` on loopback.
//!
//! Once both listeners are bound, `serve` prints one machine-readable line to
//! stdout, `ULTRAGECKO_READY {"http_port":…,"https_port":…,…}`, so a parent
//! process (the Electron shell) can pass port 0 and learn the real ports.
//!
//! `ultragecko scan [--library <dir>]` scans a library into the index, prints
//! a summary of how well its songs parse and exits.
//!
//! Data (settings, highscores, queue, library indexes, the phone certificate)
//! lives in the per-user data directory (`data_dir.rs`) unless `--data-dir` is
//! given. The song folder is saved there per device (`library_host.rs`);
//! `--library` overrides it for one run.

mod assets;
mod conn_limit;
mod lan;
mod library_cmd;
mod loopback;
mod protocol;
mod relay;
mod report;
mod tls;

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::Arc,
};

use anyhow::Context;
use axum::{
    Router,
    extract::{ConnectInfo, Path, State, WebSocketUpgrade},
    http::{StatusCode, header},
    middleware,
    response::{IntoResponse, Redirect, Response},
    routing::get,
    serve::ListenerExt,
};
use clap::{Args, Parser, Subcommand};
use qrcode::{QrCode, render::unicode};
use ultragecko_server::{
    api, data_dir, highscores,
    library::Library,
    library_host::{self, LibraryHost},
    queue::{self, Queue},
    settings,
};

use crate::{
    assets::{Assets, Bundle},
    relay::Relay,
};

#[derive(Parser, Debug)]
#[command(
    version,
    about = "ultragecko karaoke server",
    args_conflicts_with_subcommands = true
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
    /// Options of `serve`, accepted without the subcommand too.
    #[command(flatten)]
    serve: ServeArgs,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Run the game server (default).
    Serve(ServeArgs),
    /// Scan song libraries into the index, print a summary and exit.
    Scan(ScanArgs),
    /// Merge song libraries: `library plan` (analyse, write a plan) and
    /// `library apply` (execute it into an empty folder).
    Library(library_cmd::LibraryArgs),
}

/// Where songs and the index live.
#[derive(Args, Debug)]
struct LibraryArgs {
    /// Song library directory (repeatable). Overrides the folder saved on
    /// this device for this run, without changing the saved one.
    #[arg(long = "library", value_name = "DIR")]
    libraries: Vec<PathBuf>,
    /// Directory for this device's data: settings, highscores, queue,
    /// library indexes, the phone certificate (default: the per-user data
    /// directory, e.g. ~/.local/share/ultragecko on Linux).
    #[arg(long, value_name = "DIR")]
    data_dir: Option<PathBuf>,
    /// Library index file (default: <DATA_DIR>/index/<hash of the folder>.sqlite;
    /// on Windows without --data-dir under %LOCALAPPDATA%\ultragecko).
    #[arg(long, value_name = "FILE")]
    index: Option<PathBuf>,
}

impl LibraryArgs {
    /// `--data-dir`, else the per-user data directory.
    fn data_dir(&self) -> anyhow::Result<PathBuf> {
        match &self.data_dir {
            Some(d) => Ok(d.clone()),
            None => data_dir::default_data_dir().context(
                "cannot find the per-user data directory (no HOME/APPDATA); pass --data-dir",
            ),
        }
    }

    fn config(&self) -> anyhow::Result<library_host::Config> {
        Ok(library_host::Config {
            data_dir: self.data_dir()?,
            cli_roots: self.libraries.clone(),
            index: self.index.clone(),
            // Indexes and caches follow --data-dir; otherwise the platform's
            // local data folder where it differs (Windows).
            local_dir: match self.data_dir {
                Some(_) => None,
                None => data_dir::default_local_dir(),
            },
        })
    }
}

#[derive(Args, Debug)]
struct ScanArgs {
    #[command(flatten)]
    library: LibraryArgs,
    /// Example files to show per diagnostic kind.
    #[arg(long, default_value_t = 3)]
    examples: usize,
}

#[derive(Args, Debug)]
struct ServeArgs {
    /// HTTPS port for phones (listens on all interfaces; 0 = any free port).
    #[arg(long, default_value_t = 8443)]
    https_port: u16,
    /// Plain HTTP port for the game UI and API (listens on 127.0.0.1 only;
    /// 0 = any free port).
    #[arg(long, default_value_t = 8080)]
    http_port: u16,
    /// Directory for the self-signed certificate (default: <DATA_DIR>/certs).
    #[arg(long, value_name = "DIR")]
    cert_dir: Option<PathBuf>,
    /// Serve the mic pages (web/mic build) from this directory instead of the
    /// embedded copy.
    #[arg(long)]
    web_dir: Option<PathBuf>,
    /// Serve the game UI (web/app build) from this directory instead of the
    /// embedded copy.
    #[arg(long)]
    ui_dir: Option<PathBuf>,
    /// Exit when stdin reaches end of file. For parent processes (the
    /// desktop shell) so the server never outlives them, even after a crash.
    #[arg(long)]
    exit_on_stdin_close: bool,
    /// LAN address to advertise in the phone URL (default: auto-detect).
    #[arg(long)]
    advertise_ip: Option<Ipv4Addr>,
    /// Another web origin allowed to use the loopback API and sockets, e.g.
    /// `http://localhost:5173` for the UI dev server (repeatable). The game
    /// UI served by this server is always allowed.
    #[arg(long = "allow-origin", value_name = "ORIGIN")]
    allow_origins: Vec<String>,
    #[command(flatten)]
    library: LibraryArgs,
}

#[derive(Clone)]
struct AppState {
    relay: Arc<Relay>,
    /// web/mic: phone page and mic debug page.
    assets: Assets,
    /// web/app: the game UI (loopback listener only).
    ui: Assets,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "ultragecko=info".into()),
        )
        .init();
    let cli = Cli::parse();
    match cli.command {
        Some(Command::Scan(args)) => scan(args),
        Some(Command::Library(args)) => library_cmd::run(args),
        Some(Command::Serve(args)) => serve(args).await,
        None => serve(cli.serve).await,
    }
}

fn scan(args: ScanArgs) -> anyhow::Result<()> {
    let Some(r) = library_host::resolve(&args.library.config()?)? else {
        anyhow::bail!(
            "no library to scan: pass --library <DIR> (or choose a song folder in the game)"
        );
    };
    for root in &r.roots {
        library_host::check_root(root).map_err(|p| anyhow::anyhow!("{}", p.message))?;
    }
    let library = Library::open(&r.index, &r.roots)?;
    report::print_scan(&library, &r.index, args.examples)
}

async fn serve(args: ServeArgs) -> anyhow::Result<()> {
    let data_dir = args.library.data_dir()?;
    let cert_dir = args
        .cert_dir
        .clone()
        .unwrap_or_else(|| data_dir.join("certs"));
    tracing::info!(data_dir = %data_dir.display(), "data directory");

    let mut ips = lan::lan_ipv4s();
    if let Some(ip) = args.advertise_ip {
        ips.retain(|&i| i != ip);
        ips.insert(0, ip);
    }
    let advertised = ips.first().copied();
    let cert_ips: Vec<IpAddr> = ips.iter().copied().map(IpAddr::V4).collect();
    let cert = tls::load_or_generate(&cert_dir, &cert_ips)
        .with_context(|| format!("certificate in {}", cert_dir.display()))?;
    tracing::info!(
        path = %cert.cert_path.display(),
        "{} TLS certificate",
        if cert.generated { "generated new" } else { "reusing" }
    );

    // Bind first: with port 0 the real ports are only known afterwards, and
    // the phone URL must contain the real HTTPS port.
    let https_addr = SocketAddr::from(([0, 0, 0, 0], args.https_port));
    let http_addr = SocketAddr::from(([127, 0, 0, 1], args.http_port));
    let http_listener = tokio::net::TcpListener::bind(http_addr)
        .await
        .with_context(|| format!("bind {http_addr}"))?;
    let https_listener =
        std::net::TcpListener::bind(https_addr).with_context(|| format!("bind {https_addr}"))?;
    https_listener.set_nonblocking(true)?;
    let http_port = http_listener.local_addr()?.port();
    let https_port = https_listener.local_addr()?.port();

    let host = advertised.map_or("localhost".to_string(), |ip| ip.to_string());
    let phone_url = format!("https://{host}:{https_port}/mic");
    let state = AppState {
        relay: Relay::new(phone_url.clone()),
        assets: Assets::new(Bundle::Mic, args.web_dir.clone()),
        ui: Assets::new(Bundle::App, args.ui_dir.clone()),
    };
    for (assets, page) in [(&state.assets, "mic.html"), (&state.ui, "index.html")] {
        if !assets.has(page) {
            tracing::warn!(
                "{page} not built: run `{}` (pages will 404)",
                assets.build_hint()
            );
        }
    }

    let host = LibraryHost::open(&args.library.config()?)?;
    let queue = Queue::open(&data_dir, queue::Limits::default());
    host.set_queue(Arc::clone(&queue));
    if let Some(lib) = host.current() {
        lib.start_scan();
    }
    let https_app = lan_router(state.clone(), Arc::clone(&queue), Arc::clone(&host));
    let http_app = loopback_router(state.clone(), &data_dir, &queue, &host).layer(
        middleware::from_fn_with_state(
            loopback::Allowed::new(http_port, &args.allow_origins),
            loopback::guard,
        ),
    );

    // ring is deprecated in rustls for lacking post-quantum key exchange; that
    // does not matter for a LAN-only self-signed listener and it avoids the
    // C/CMake toolchain aws-lc-rs needs.
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
    provider
        .install_default()
        .map_err(|_| anyhow::anyhow!("rustls crypto provider already installed"))?;
    let tls_config =
        axum_server::tls_rustls::RustlsConfig::from_pem(cert.cert_pem, cert.key_pem).await?;

    print_banner(&phone_url, &ips, http_port);
    let info = host.info();
    match (host.current(), &info.problem) {
        (Some(lib), _) => println!(
            "  Song library: {} (index {}, scanning in background)\n",
            info.roots.join(", "),
            lib.db_path().display()
        ),
        (None, Some(p)) => println!("  Song library: unavailable. {}\n", p.message),
        (None, None) => println!(
            "  Song library: none yet (choose a song folder in the game, or pass --library <DIR>)\n"
        ),
    }
    println!("  Data:        {}\n", data_dir.display());
    let ready = serde_json::json!({
        "http_port": http_port,
        "https_port": https_port,
        "http_url": format!("http://127.0.0.1:{http_port}/"),
        "phone_url": phone_url,
        "library": info.status,
        "data_dir": data_dir,
    });
    {
        use std::io::Write;
        let mut out = std::io::stdout().lock();
        writeln!(out, "ULTRAGECKO_READY {ready}")?;
        out.flush()?;
    }
    let stdin_closed = async {
        if args.exit_on_stdin_close {
            wait_for_stdin_eof().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    // TCP_NODELAY on both listeners: without it, a small write that follows
    // another (the WebSocket `welcome`/`snapshot` after the upgrade response,
    // a file body after its headers) waits for the peer's delayed ACK, about
    // 40 ms (docs/performance.md).
    let mut https = axum_server::from_tcp(https_listener)?
        .acceptor(
            axum_server::tls_rustls::RustlsAcceptor::new(tls_config).acceptor(
                conn_limit::LimitAcceptor::new(
                    axum_server::accept::NoDelayAcceptor::new(),
                    conn_limit::Limits::new(conn_limit::MAX_TOTAL, conn_limit::MAX_PER_IP),
                ),
            ),
        )
        // A connection must send its first request soon, and each request's
        // headers within the timeout (slow-loris).
        .first_request_timeout(std::time::Duration::from_secs(15));
    https
        .http_builder()
        .http1()
        .header_read_timeout(std::time::Duration::from_secs(15));
    let https = https.serve(https_app.into_make_service_with_connect_info::<SocketAddr>());
    let http = axum::serve(
        http_listener.tap_io(|tcp| {
            if let Err(e) = tcp.set_nodelay(true) {
                tracing::debug!("TCP_NODELAY: {e}");
            }
        }),
        http_app.into_make_service_with_connect_info::<SocketAddr>(),
    );
    let result = tokio::select! {
        r = https => r.context("https server"),
        r = http.into_future() => r.context("http server"),
        _ = tokio::signal::ctrl_c() => {
            tracing::info!("interrupted; shutting down");
            Ok(())
        }
        _ = terminated() => {
            tracing::info!("terminated; shutting down");
            Ok(())
        }
        _ = stdin_closed => {
            tracing::info!("stdin closed; shutting down");
            Ok(())
        }
    };
    // Stop the scan and thumbnail pass between files rather than mid-write
    // (SQLite would roll an interrupted transaction back anyway).
    host.shutdown();
    if let Some(lib) = host.current() {
        let _ =
            tokio::task::spawn_blocking(move || lib.wait_idle(std::time::Duration::from_secs(3)))
                .await;
    }
    result
}

/// Resolves on SIGTERM (Unix). On Windows the shell closes stdin instead
/// (`--exit-on-stdin-close`).
async fn terminated() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(e) => {
                tracing::warn!("cannot listen for SIGTERM: {e}");
                std::future::pending::<()>().await;
            }
        }
    }
    #[cfg(not(unix))]
    std::future::pending::<()>().await;
}

/// The loopback listener's routes: the game UI, the mic debug page, the host
/// socket and the full API. Wrap it in [`loopback::guard`].
fn loopback_router(
    state: AppState,
    data_dir: &std::path::Path,
    queue: &Arc<Queue>,
    host: &Arc<LibraryHost>,
) -> Router {
    Router::new()
        .route(
            "/",
            get(|State(s): State<AppState>| async move { s.ui.serve("index.html").await }),
        )
        .route("/app/{*path}", get(ui_file))
        .route(
            "/debug/mics",
            get(|State(s): State<AppState>| async move { s.assets.serve("host.html").await }),
        )
        .route("/ws/host", get(ws_host))
        .route("/qr.svg", get(qr_svg))
        .merge(common_routes())
        .route("/{*path}", get(static_file))
        .with_state(state)
        .nest("/api/v1/settings", settings::router(data_dir))
        .nest("/api/v1/highscores", highscores::router(data_dir))
        .nest(
            "/api/v1/queue",
            queue::routes::host_router(Arc::clone(queue), Arc::clone(host)),
        )
        .nest("/api/v1/library", library_host::router(Arc::clone(host)))
        .nest("/api/v1", api::router_for(Arc::clone(host)))
}

/// The HTTPS listener on all interfaces: everything a phone on the LAN can
/// reach. Only the phone page, its assets, the mic WebSocket and the guest API
/// (read-only library subset + the queue, `/guest/v1`); never `/api/v1`.
fn lan_router(state: AppState, queue: Arc<Queue>, library: Arc<LibraryHost>) -> Router {
    Router::new()
        .route("/", get(|| async { Redirect::temporary("/mic") }))
        .merge(common_routes())
        .route("/{*path}", get(lan_static_file))
        .with_state(state)
        .nest("/guest/v1", queue::routes::guest_router(queue, library))
}

/// Routes served on both listeners.
fn common_routes() -> Router<AppState> {
    Router::new()
        .route(
            "/mic",
            get(|State(s): State<AppState>| async move { s.assets.serve("mic.html").await }),
        )
        .route("/ws/mic", get(ws_mic))
}

async fn static_file(State(s): State<AppState>, Path(path): Path<String>) -> Response {
    s.assets.serve(&path).await
}

/// Static files on the LAN listener: the mic debug page belongs to the
/// loopback listener (`/debug/mics`), whatever spelling the path uses.
async fn lan_static_file(State(s): State<AppState>, Path(path): Path<String>) -> Response {
    match assets::normalize(&path) {
        Some(p) if !p.eq_ignore_ascii_case("host.html") => s.assets.serve(&p).await,
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn ui_file(State(s): State<AppState>, Path(path): Path<String>) -> Response {
    s.ui.serve(&format!("app/{path}")).await
}

/// Resolves when stdin is closed (the parent process went away).
async fn wait_for_stdin_eof() {
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = [0u8; 256];
        let mut stdin = std::io::stdin();
        while matches!(stdin.read(&mut buf), Ok(n) if n > 0) {}
        let _ = tx.send(());
    });
    let _ = rx.await;
}

async fn ws_mic(
    State(s): State<AppState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    ws: WebSocketUpgrade,
) -> Response {
    s.relay.mic_upgrade(ws, remote)
}

async fn ws_host(State(s): State<AppState>, ws: WebSocketUpgrade) -> Response {
    s.relay.host_upgrade(ws)
}

async fn qr_svg(State(s): State<AppState>) -> Response {
    let svg = QrCode::new(s.relay.phone_url.as_bytes())
        .map(|code| {
            code.render::<qrcode::render::svg::Color>()
                .min_dimensions(256, 256)
                .build()
        })
        .unwrap_or_default();
    ([(header::CONTENT_TYPE, "image/svg+xml")], svg).into_response()
}

fn print_banner(phone_url: &str, ips: &[Ipv4Addr], http_port: u16) {
    println!();
    println!("  Game UI:     http://127.0.0.1:{http_port}/");
    println!("  Mic debug:   http://127.0.0.1:{http_port}/debug/mics");
    println!("  Phone mic:   {phone_url}");
    if ips.len() > 1 {
        let others: Vec<String> = ips[1..].iter().map(ToString::to_string).collect();
        println!("  (other LAN addresses: {})", others.join(", "));
    }
    if ips.is_empty() {
        println!("  No LAN address found; phones cannot connect until one is available.");
    }
    if let Ok(code) = QrCode::new(phone_url.as_bytes()) {
        let qr = code
            .render::<unicode::Dense1x2>()
            .dark_color(unicode::Dense1x2::Light)
            .light_color(unicode::Dense1x2::Dark)
            .quiet_zone(true)
            .build();
        println!("\n{qr}\n");
    }
    println!(
        "  The phone will warn about the self-signed certificate once; accept it to continue."
    );
    println!();
}

#[cfg(test)]
mod tests {
    //! What the LAN (HTTPS) listener exposes. Any device on the network can
    //! reach it, so this checks actively that nothing beyond the phone page,
    //! the mic socket and the guest API answers there.

    use std::fs;

    use axum::{
        body::Body,
        extract::connect_info::MockConnectInfo,
        http::{Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use super::*;

    #[tokio::test]
    async fn lan_listener_exposes_only_the_phone_surface() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("Songs");
        let dir = root.join("song");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("song.txt"),
            "#TITLE:Secret Song\n#ARTIST:Someone\n#MP3:song.ogg\n#VIDEO:song.mp4\n#COVER:cover.jpg\n#BACKGROUND:bg.jpg\n#BPM:100\n: 0 4 0 la\nE\n",
        )
        .unwrap();
        for f in ["song.ogg", "song.mp4", "cover.jpg", "bg.jpg"] {
            fs::write(dir.join(f), b"OggS-media").unwrap();
        }
        let data = tmp.path().join("data");
        let lib = Library::open(&data.join("library.sqlite"), &[root]).unwrap();
        lib.scan_blocking().unwrap();
        fs::write(data.join("settings.json"), br#"{"secret": 1}"#).unwrap();
        let id = lib
            .with_conn(|c| {
                let p = ultragecko_server::library::query::list_songs(c, &Default::default())?;
                Ok::<_, ultragecko_server::library::QueryError>(p.items[0].id.clone())
            })
            .unwrap();
        let web = tmp.path().join("web");
        fs::create_dir_all(&web).unwrap();
        fs::write(web.join("mic.html"), "<!doctype html>phone page").unwrap();
        fs::write(web.join("host.html"), "<!doctype html>mic debug page").unwrap();
        let state = AppState {
            relay: Relay::new("https://192.0.2.1:8443/mic".into()),
            assets: Assets::new(Bundle::Mic, Some(web)),
            ui: Assets::new(Bundle::App, Some(tmp.path().join("no-ui"))),
        };
        let queue = Queue::open(&data, queue::Limits::default());
        let app = lan_router(state, queue, LibraryHost::fixed(Some(Arc::clone(&lib)))).layer(
            MockConnectInfo(SocketAddr::from(([192, 168, 1, 77], 40000))),
        );

        let send = |method: &str, uri: String| {
            let req = Request::builder()
                .method(method)
                .uri(uri)
                .header("content-type", "application/json")
                .header("x-device-id", "0123456789abcdef01234567")
                .body(Body::from(if method == "GET" {
                    String::new()
                } else {
                    r#"{"song_id":"x","name":"n","enabled":false}"#.into()
                }))
                .unwrap();
            let app = app.clone();
            async move {
                let res = app.oneshot(req).await.unwrap();
                let status = res.status();
                let body = res.into_body().collect().await.unwrap().to_bytes();
                (status, String::from_utf8_lossy(&body).into_owned())
            }
        };

        // Intended surface.
        for uri in [
            "/mic".to_string(),
            "/guest/v1/songs".into(),
            "/guest/v1/songs?q=secret".into(),
            format!("/guest/v1/songs/{id}"),
            format!("/guest/v1/songs/{id}/cover"),
            "/guest/v1/queue".into(),
        ] {
            let (s, _) = send("GET", uri.clone()).await;
            assert_eq!(s, StatusCode::OK, "{uri} should be reachable");
        }
        assert_eq!(
            send("GET", "/".into()).await.0,
            StatusCode::TEMPORARY_REDIRECT
        );

        // Everything else is not. The full library API, files, settings, scan
        // control, problems, highscores, host queue control, host socket,
        // game UI, mic debug page and QR code.
        let forbidden: Vec<(&str, String)> = vec![
            ("GET", "/api/v1/songs".into()),
            ("GET", format!("/api/v1/songs/{id}")),
            ("GET", format!("/api/v1/songs/{id}/audio")),
            ("GET", format!("/api/v1/songs/{id}/txt")),
            ("GET", format!("/api/v1/songs/{id}/video")),
            ("GET", format!("/api/v1/songs/{id}/cover")),
            ("GET", format!("/api/v1/songs/{id}/background")),
            ("GET", "/api/v1/settings".into()),
            ("PUT", "/api/v1/settings".into()),
            ("GET", "/api/v1/scan".into()),
            ("GET", "/api/v1/library".into()),
            ("PUT", "/api/v1/library".into()),
            ("POST", "/api/v1/library/retry".into()),
            ("GET", "/api/v1/library/file?library_id=1&path=a.txt".into()),
            ("GET", "/guest/v1/library".into()),
            ("POST", "/api/v1/scan".into()),
            ("GET", "/api/v1/stats".into()),
            ("GET", "/api/v1/origins".into()),
            ("GET", "/api/v1/problems".into()),
            ("GET", "/api/v1/highscores".into()),
            ("POST", "/api/v1/highscores".into()),
            ("GET", "/api/v1/queue".into()),
            ("POST", "/api/v1/queue".into()),
            ("DELETE", "/api/v1/queue".into()),
            ("PUT", "/api/v1/queue/config".into()),
            ("POST", "/api/v1/queue/playing".into()),
            ("PUT", "/api/v1/queue/seats".into()),
            ("PUT", "/api/v1/queue/lineup".into()),
            ("DELETE", "/api/v1/queue/lineup".into()),
            ("PUT", "/api/v1/queue/lineup/players".into()),
            ("POST", "/api/v1/queue/lineup/singers".into()),
            ("GET", "/api/v1/queue/events".into()),
            ("GET", "/ws/host".into()),
            ("GET", "/qr.svg".into()),
            ("GET", "/debug/mics".into()),
            ("GET", "/app/index.html".into()),
            ("GET", format!("/guest/v1/songs/{id}/audio")),
            ("GET", format!("/guest/v1/songs/{id}/txt")),
            ("GET", format!("/guest/v1/songs/{id}/video")),
            ("GET", format!("/guest/v1/songs/{id}/background")),
            ("GET", "/guest/v1/settings".into()),
            ("GET", "/guest/v1/scan".into()),
            ("PUT", "/guest/v1/queue/config".into()),
            ("POST", "/guest/v1/queue/playing".into()),
            ("PUT", "/guest/v1/queue/seats".into()),
            ("PUT", "/guest/v1/lineup".into()),
            ("DELETE", "/guest/v1/lineup".into()),
            ("PUT", "/guest/v1/lineup/players".into()),
            ("POST", "/guest/v1/lineup/singers".into()),
            ("DELETE", "/guest/v1/queue".into()),
            ("POST", "/api/v1/queue/flags".into()),
            ("DELETE", "/guest/v1/flags/1".into()),
            ("GET", "/guest/v1/flags/1/file".into()),
            ("GET", "/guest/v1/../api/v1/settings".into()),
            ("GET", "/guest/v1/songs/../../api/v1/settings".into()),
            ("GET", "/%2e%2e/data/settings.json".into()),
            ("GET", "/host.html".into()),
            ("GET", "//host.html".into()),
            ("GET", "/HOST.html".into()),
            ("GET", "/./host.html".into()),
        ];
        for (method, uri) in forbidden {
            let (s, body) = send(method, uri.clone()).await;
            assert!(
                s.is_client_error(),
                "{method} {uri} must not be served on the LAN listener, got {s}: {body}"
            );
            assert!(!body.contains("OggS") && !body.contains("secret") && !body.contains("#TITLE"));
        }
        // No scan was started and settings were not touched by any of this.
        assert!(!lib.scan_status().running);
        assert_eq!(
            fs::read(data.join("settings.json")).unwrap(),
            br#"{"secret": 1}"#
        );
    }

    /// The loopback listener refuses other hosts (DNS rebinding) and other
    /// web pages (foreign `Origin`), also for WebSocket upgrades; the game
    /// UI's own origin and clients without `Origin` are served.
    #[tokio::test]
    async fn loopback_listener_checks_host_and_origin() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let state = AppState {
            relay: Relay::new("https://192.0.2.1:8443/mic".into()),
            assets: Assets::new(Bundle::Mic, Some(tmp.path().join("no-web"))),
            ui: Assets::new(Bundle::App, Some(tmp.path().join("no-ui"))),
        };
        let queue = Queue::open(&data, queue::Limits::default());
        let host = LibraryHost::fixed(None);
        let app = loopback_router(state, &data, &queue, &host)
            .layer(middleware::from_fn_with_state(
                loopback::Allowed::new(4321, &["http://localhost:5173".into()]),
                loopback::guard,
            ))
            .layer(MockConnectInfo(SocketAddr::from(([127, 0, 0, 1], 40000))));

        let send = |method: &str, uri: &str, host: Option<&str>, origin: Option<&str>, ws: bool| {
            let mut req = Request::builder().method(method).uri(uri);
            if let Some(h) = host {
                req = req.header("host", h);
            }
            if let Some(o) = origin {
                req = req.header("origin", o);
            }
            if ws {
                req = req
                    .header("connection", "upgrade")
                    .header("upgrade", "websocket")
                    .header("sec-websocket-version", "13")
                    .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==");
            }
            let req = req.body(Body::empty()).unwrap();
            let app = app.clone();
            async move { app.oneshot(req).await.unwrap().status() }
        };
        let me = Some("127.0.0.1:4321");
        let ui = Some("http://127.0.0.1:4321");

        // Served: own origin, no origin, localhost, the dev server.
        assert_eq!(
            send("GET", "/api/v1/settings", me, None, false).await,
            StatusCode::OK
        );
        assert_eq!(
            send("GET", "/api/v1/settings", me, ui, false).await,
            StatusCode::OK
        );
        assert_eq!(
            send(
                "GET",
                "/api/v1/settings",
                Some("localhost:4321"),
                Some("http://localhost:4321"),
                false
            )
            .await,
            StatusCode::OK
        );
        assert_eq!(
            send(
                "GET",
                "/api/v1/settings",
                Some("localhost:5173"),
                Some("http://localhost:5173"),
                false
            )
            .await,
            StatusCode::OK
        );
        assert_eq!(
            send("GET", "/api/v1/settings", None, None, false).await,
            StatusCode::OK
        );

        // DNS rebinding: a foreign name in Host, with or without Origin.
        for (h, o) in [
            (Some("evil.example:4321"), None),
            (Some("evil.example:4321"), Some("http://evil.example:4321")),
            (Some("127.0.0.1:9999"), None),
        ] {
            assert_eq!(
                send("GET", "/api/v1/settings", h, o, false).await,
                StatusCode::FORBIDDEN
            );
            assert_eq!(
                send("PUT", "/api/v1/library", h, o, false).await,
                StatusCode::FORBIDDEN
            );
        }
        // Another page in the user's browser.
        let evil = Some("https://evil.example");
        for (m, u) in [
            ("GET", "/api/v1/settings"),
            ("POST", "/api/v1/scan"),
            ("POST", "/api/v1/library/retry"),
            ("GET", "/"),
            ("GET", "/qr.svg"),
        ] {
            assert_eq!(
                send(m, u, me, evil, false).await,
                StatusCode::FORBIDDEN,
                "{m} {u}"
            );
        }
        // WebSocket upgrades: refused for a foreign origin; the UI's own gets
        // past the guard (this mock connection cannot actually upgrade).
        for path in ["/ws/host", "/ws/mic"] {
            assert_eq!(
                send("GET", path, me, evil, true).await,
                StatusCode::FORBIDDEN
            );
            assert_eq!(
                send("GET", path, Some("evil.example:4321"), None, true).await,
                StatusCode::FORBIDDEN
            );
            assert_ne!(send("GET", path, me, ui, true).await, StatusCode::FORBIDDEN);
            assert_ne!(
                send("GET", path, me, None, true).await,
                StatusCode::FORBIDDEN
            );
        }
    }
}
