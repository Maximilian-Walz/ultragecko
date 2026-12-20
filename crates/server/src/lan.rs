//! Discovering the LAN addresses phones can reach us on.

use std::net::{IpAddr, Ipv4Addr, UdpSocket};

/// All non-loopback, non-link-local IPv4 addresses of interfaces that are up,
/// best candidate for the phone URL first.
pub fn lan_ipv4s() -> Vec<Ipv4Addr> {
    let mut found: Vec<(i32, Ipv4Addr)> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| i.is_oper_up() && !i.is_loopback() && !i.is_link_local())
        .filter_map(|i| match i.ip() {
            IpAddr::V4(ip) => Some((rank(&i.name, ip), ip)),
            IpAddr::V6(_) => None,
        })
        .collect();
    // The address the OS would use for outbound traffic wins if available.
    // (UDP connect sends nothing; it only asks the routing table.)
    let routed = UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect("192.0.2.1:9").map(|()| s))
        .and_then(|s| s.local_addr())
        .ok()
        .and_then(|a| match a.ip() {
            IpAddr::V4(ip) => Some(ip),
            IpAddr::V6(_) => None,
        });
    for (r, ip) in &mut found {
        if Some(*ip) == routed {
            *r -= 100;
        }
    }
    found.sort();
    found.dedup_by_key(|(_, ip)| *ip);
    found.into_iter().map(|(_, ip)| ip).collect()
}

/// Lower is better: private home/office ranges on physical-looking
/// interfaces before container bridges and VPNs.
fn rank(if_name: &str, ip: Ipv4Addr) -> i32 {
    let virtual_if = [
        "docker",
        "br-",
        "veth",
        "virbr",
        "vmnet",
        "vboxnet",
        "tun",
        "tap",
        "wg",
        "zt",
        "tailscale",
        "utun",
    ]
    .iter()
    .any(|p| if_name.starts_with(p));
    let mut r = if ip.is_private() { 0 } else { 10 };
    if virtual_if {
        r += 20;
    }
    r
}
