//! Small pieces with no home: base64url, RFC 3339 times, ids, the clock.
use buffaflow_core::{Clock, Ids};
use std::time::{SystemTime, UNIX_EPOCH};

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// No padding, as Node's "base64url".
pub fn base64url(data: &[u8]) -> String {
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..=chunk.len() {
            out.push(B64[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}
/// base64url or base64, with or without padding.
pub fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let (mut acc, mut bits) = (0u32, 0);
    for c in text.bytes().filter(|c| *c != b'=') {
        let c = match c {
            b'+' => b'-',
            b'/' => b'_',
            c => c,
        };
        acc = acc << 6 | B64.iter().position(|b| *b == c)? as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

/// %XX and + undone, as a query string has them.
pub fn percent_decode(text: &str, plus: bool) -> String {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16);
        match b[i] {
            b'%' if i + 2 < b.len() && hex(b[i + 1]).is_some() && hex(b[i + 2]).is_some() => {
                out.push((hex(b[i + 1]).unwrap() * 16 + hex(b[i + 2]).unwrap()) as u8);
                i += 2;
            }
            b'+' if plus => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// (year, month, day, hour, minute, second, ms) of a time in ms since the epoch, UTC.
pub fn civil(ms: f64) -> (i64, u32, u32, u32, u32, u32, u32) {
    let ms = ms.floor() as i64;
    let (days, rem) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Days to a date (Howard Hinnant's civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = ((doy - (153 * mp + 2) / 5 + 1) as u32, if mp < 10 { mp + 3 } else { mp - 9 } as u32);
    let y = yoe + era * 400 + (m <= 2) as i64;
    (y, m, d, (rem / 3_600_000) as u32, (rem / 60_000 % 60) as u32, (rem / 1000 % 60) as u32, (rem % 1000) as u32)
}
/// "2026-12-08T07:49:43.401Z": no fraction for a whole second, as proto JSON writes a Timestamp.
pub fn rfc3339(ms: f64) -> String {
    let (y, mo, d, h, mi, s, milli) = civil(ms);
    let frac = if milli == 0 { String::new() } else { format!(".{milli:03}") };
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}{frac}Z")
}
/// "07:49:43.401", with the date in front when it isn't today's. UTC: there is no time zone data in here.
pub fn clock_time(ms: f64) -> String {
    let (y, mo, d, h, mi, s, milli) = civil(ms);
    let time = format!("{h:02}:{mi:02}:{s:02}.{milli:03}");
    let today = civil(now_ms());
    if (y, mo, d) == (today.0, today.1, today.2) {
        return time;
    }
    format!("{y:04}-{mo:02}-{d:02} {time}")
}

pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}
pub struct SystemClock;
impl Clock for SystemClock {
    fn now(&self) -> f64 {
        now_ms()
    }
}

fn random_bytes(n: usize) -> Vec<u8> {
    use std::io::Read;
    let mut buf = vec![0u8; n];
    if std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).is_err() {
        // No urandom: the standard library's per-process random keys, hashed with the time.
        use std::hash::{BuildHasher, Hasher};
        for (i, b) in buf.iter_mut().enumerate() {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos()) + i as u128);
            *b = h.finish() as u8;
        }
    }
    buf
}
/// A ULID: 10 characters of time, 16 random.
pub fn ulid(now: f64) -> String {
    const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut t = now as u64;
    let mut time = [b'0'; 10];
    for c in time.iter_mut().rev() {
        *c = CROCKFORD[(t % 32) as usize];
        t /= 32;
    }
    let rand: String = random_bytes(16).iter().map(|b| CROCKFORD[(b % 32) as usize] as char).collect();
    format!("{}{rand}", String::from_utf8_lossy(&time))
}
/// "run_" + a ULID.
pub struct UlidIds;
impl Ids for UlidIds {
    fn run(&self) -> String {
        format!("run_{}", ulid(now_ms()))
    }
}

/// 1234 -> "1.2s", 61000 -> "1m1s", as the TS CLI prints a duration.
pub fn format_duration(ms: f64) -> String {
    if ms < 1000.0 {
        return format!("{}ms", ms.round());
    }
    if ms < 60_000.0 {
        return if ms < 10_000.0 { format!("{:.1}s", ms / 1000.0) } else { format!("{:.0}s", ms / 1000.0) };
    }
    let s = (ms / 1000.0).round() as u64;
    let parts = [(s / 86_400, "d"), (s % 86_400 / 3600, "h"), (s % 3600 / 60, "m"), (s % 60, "s")];
    parts.iter().filter(|p| p.0 > 0).take(2).map(|(n, u)| format!("{n}{u}")).collect()
}
