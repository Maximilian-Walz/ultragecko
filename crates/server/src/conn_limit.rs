//! Connection caps for the HTTPS (LAN) listener: any device on the network
//! can open connections, and every open connection holds a file descriptor
//! that the loopback listener, the song index and the files being served
//! also need. Connections over a cap are closed right after `accept`.
//!
//! The per-address cap does not apply to loopback clients (this machine).

use std::{
    collections::HashMap,
    future::Future,
    io,
    net::IpAddr,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
};

use axum_server::accept::Accept;
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
};

/// Default caps: a phone browser opens at most ~6 HTTP/1.1 connections per
/// host plus the mic WebSocket and the queue event stream.
pub const MAX_TOTAL: usize = 256;
pub const MAX_PER_IP: usize = 32;

#[derive(Default)]
struct Counts {
    total: usize,
    per_ip: HashMap<IpAddr, usize>,
}

pub struct Limits {
    max_total: usize,
    max_per_ip: usize,
    counts: Mutex<Counts>,
}

impl Limits {
    pub fn new(max_total: usize, max_per_ip: usize) -> Arc<Self> {
        Arc::new(Self {
            max_total,
            max_per_ip,
            counts: Mutex::default(),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Counts> {
        self.counts.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Takes a slot for a connection from `ip`, or `None` over a cap.
    pub fn acquire(self: &Arc<Self>, ip: IpAddr) -> Option<Slot> {
        let per_ip = !ip.is_loopback();
        let mut c = self.lock();
        if c.total >= self.max_total {
            return None;
        }
        if per_ip {
            let n = c.per_ip.entry(ip).or_default();
            if *n >= self.max_per_ip {
                return None;
            }
            *n += 1;
        }
        c.total += 1;
        Some(Slot {
            limits: Arc::clone(self),
            ip,
            per_ip,
        })
    }
}

/// An open connection's slot; freed when the connection is dropped.
pub struct Slot {
    limits: Arc<Limits>,
    ip: IpAddr,
    per_ip: bool,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut c = self.limits.lock();
        c.total = c.total.saturating_sub(1);
        if self.per_ip
            && let Some(n) = c.per_ip.get_mut(&self.ip)
        {
            *n = n.saturating_sub(1);
            if *n == 0 {
                c.per_ip.remove(&self.ip);
            }
        }
    }
}

/// Wraps another acceptor; refuses connections over the caps.
#[derive(Clone)]
pub struct LimitAcceptor<A> {
    inner: A,
    limits: Arc<Limits>,
}

impl<A> LimitAcceptor<A> {
    pub fn new(inner: A, limits: Arc<Limits>) -> Self {
        Self { inner, limits }
    }
}

impl<A, S> Accept<TcpStream, S> for LimitAcceptor<A>
where
    A: Accept<TcpStream, S> + Clone + Send + 'static,
    A::Future: Send + 'static,
    A::Stream: Send + 'static,
    A::Service: Send + 'static,
    S: Send + 'static,
{
    type Stream = Limited<A::Stream>;
    type Service = A::Service;
    type Future = Pin<Box<dyn Future<Output = io::Result<(Self::Stream, Self::Service)>> + Send>>;

    fn accept(&self, stream: TcpStream, service: S) -> Self::Future {
        let slot = stream
            .peer_addr()
            .ok()
            .and_then(|a| self.limits.acquire(a.ip()));
        let inner = self.inner.clone();
        Box::pin(async move {
            let Some(slot) = slot else {
                tracing::debug!("LAN connection refused: too many connections");
                return Err(io::Error::other("too many connections"));
            };
            let (stream, service) = inner.accept(stream, service).await?;
            Ok((
                Limited {
                    inner: stream,
                    _slot: slot,
                },
                service,
            ))
        })
    }
}

/// A stream that holds its connection slot.
pub struct Limited<T> {
    inner: T,
    _slot: Slot,
}

impl<T: AsyncRead + Unpin> AsyncRead for Limited<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Limited<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn caps_connections_per_address_and_in_total() {
        let limits = Limits::new(3, 2);
        let lan = |n: u8| IpAddr::from([192, 168, 1, n]);
        let a1 = limits.acquire(lan(1)).unwrap();
        let _a2 = limits.acquire(lan(1)).unwrap();
        assert!(limits.acquire(lan(1)).is_none(), "per address");
        let _b = limits.acquire(lan(2)).unwrap();
        assert!(limits.acquire(lan(3)).is_none(), "total");
        drop(a1);
        assert!(limits.acquire(lan(1)).is_some(), "freed on drop");

        // Real sockets through the acceptor: the third is closed at once.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let acceptor = LimitAcceptor::new(axum_server::accept::DefaultAcceptor, Limits::new(2, 2));
        let mut held = Vec::new();
        let mut refused = 0;
        for _ in 0..3 {
            let _client = TcpStream::connect(addr).await.unwrap();
            let (server_side, _) = listener.accept().await.unwrap();
            match acceptor.accept(server_side, ()).await {
                Ok(s) => held.push((s, _client)),
                Err(_) => refused += 1,
            }
        }
        assert_eq!((held.len(), refused), (2, 1));
    }
}
