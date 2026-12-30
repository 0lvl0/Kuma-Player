use std::net::{IpAddr, Ipv4Addr};

// Only the Kikoeru address field accepts a bare host:port. Keep loopback,
// public sources and VPN ranges that need not be local out of this prompt.
pub(super) fn local_address(raw: &str, host_port: bool) -> bool {
    let raw = raw.trim();
    let parsed = if host_port && !raw.contains("://") && raw.contains(':') {
        tauri::Url::parse(&format!("http://{raw}"))
    } else {
        tauri::Url::parse(raw)
    };
    let Ok(url) = parsed else { return false };
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.');
    let v4 = |ip: Ipv4Addr| ip.is_private() || ip.is_link_local();
    match host.trim_matches(['[', ']']).parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => v4(ip),
        Ok(IpAddr::V6(ip)) => ip
            .to_ipv4_mapped()
            .map(v4)
            .unwrap_or_else(|| ip.is_unique_local() || ip.is_unicast_link_local()),
        Err(_) => {
            host.ends_with(".local")
                || host.ends_with(".lan")
                || host.ends_with(".home.arpa")
                || (!host.is_empty() && !host.contains('.') && host != "localhost")
        }
    }
}

#[test]
fn local_source_detection_matches_the_address_contract() {
    for raw in [
        "nas:8080",
        "192.168.0.2:7777",
        "https://nas.local./k",
        "http://[::ffff:192.168.1.1]",
        "http://[fd00::1]",
        "https://nas.home.arpa./",
    ] {
        assert!(local_address(raw, true), "{raw}");
    }
    for raw in [
        "192.168.0.2",
        "https://api.asmr.one",
        "http://localhost",
        "http://127.0.0.1:1420",
        "http://[::1]/",
        "https://[::ffff:127.0.0.1]",
        "http://100.70.1.1",
        "ftp://nas.local",
        "http://u:p@nas.local",
    ] {
        assert!(!local_address(raw, true), "{raw}");
    }
    assert!(!local_address("nas:8080", false));
}
