//! HTTP/1.1, as little of it as `buffaflow dev` and a host call need: a server with one thread per connection, whole
//! or streamed (chunked) answers, and a client for one POST. Plain HTTP only: no TLS in here.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;

pub struct Request {
    pub method: String,
    /// The path, still percent-encoded, without its query.
    pub path: String,
    pub query: String,
    /// Names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|h| h.0 == name).map(|h| h.1.as_str())
    }
    /// A query value, decoded.
    pub fn param(&self, name: &str) -> Option<String> {
        self.query.split('&').filter_map(|pair| pair.split_once('=').or(Some((pair, "")))).find(|(k, _)| *k == name).map(|(_, v)| crate::util::percent_decode(v, true))
    }
}

pub enum Reply {
    Full { status: u16, headers: Vec<(String, String)>, body: Vec<u8> },
    /// Sent as it comes, chunked, until the sender is dropped. A quiet 15 s sends `ping`. `gone` is set when the
    /// reader has left.
    Stream { headers: Vec<(String, String)>, chunks: Receiver<Vec<u8>>, ping: Vec<u8>, gone: Arc<AtomicBool> },
}

/// The most a request's body may be; a route with a smaller limit checks it itself.
pub const BODY_MAX: usize = 10 * 1024 * 1024;
const HEAD_MAX: usize = 64 * 1024;

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        304 => "Not Modified",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

fn read_chunked(r: &mut impl BufRead, limit: usize) -> std::io::Result<Option<Vec<u8>>> {
    let mut body = Vec::new();
    loop {
        let mut line = String::new();
        r.read_line(&mut line)?;
        let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or(""), 16).map_err(|_| std::io::ErrorKind::InvalidData)?;
        if body.len() + size > limit {
            return Ok(None);
        }
        let at = body.len();
        body.resize(at + size, 0);
        r.read_exact(&mut body[at..])?;
        let mut crlf = String::new();
        r.read_line(&mut crlf)?;
        if size == 0 {
            return Ok(Some(body));
        }
    }
}

/// Ok(None): the connection closed between requests. Err(status): a request this server refuses.
fn read_request(r: &mut BufReader<TcpStream>) -> Result<Option<Request>, u16> {
    let mut line = String::new();
    match r.read_line(&mut line) {
        Ok(0) | Err(_) => return Ok(None),
        Ok(_) => {}
    }
    let mut parts = line.split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else { return Err(400) };
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut req = Request { method: method.into(), path: path.into(), query: query.into(), headers: Vec::new(), body: Vec::new() };
    let mut head = line.len();
    loop {
        let mut h = String::new();
        if r.read_line(&mut h).map_err(|_| 400u16)? == 0 {
            return Ok(None);
        }
        head += h.len();
        if head > HEAD_MAX {
            return Err(400);
        }
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        let (name, value) = h.split_once(':').ok_or(400u16)?;
        req.headers.push((name.trim().to_ascii_lowercase(), value.trim().into()));
    }
    if req.header("transfer-encoding").is_some_and(|t| t.to_ascii_lowercase().contains("chunked")) {
        req.body = read_chunked(r, BODY_MAX).map_err(|_| 400u16)?.ok_or(413u16)?;
    } else if let Some(n) = req.header("content-length") {
        let n: usize = n.parse().map_err(|_| 400u16)?;
        if n > BODY_MAX {
            return Err(413);
        }
        req.body = vec![0; n];
        r.read_exact(&mut req.body).map_err(|_| 400u16)?;
    }
    Ok(Some(req))
}

fn write_head(w: &mut TcpStream, status: u16, headers: &[(String, String)], length: Option<usize>, close: bool) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {status} {}\r\n", reason(status));
    for (name, value) in headers {
        head += &format!("{name}: {value}\r\n");
    }
    match length {
        // A 304 has no body, and its length would have to be the 200's: it says none.
        Some(_) if status == 304 => {}
        Some(n) => head += &format!("content-length: {n}\r\n"),
        None => head += "transfer-encoding: chunked\r\n",
    }
    head += if close { "connection: close\r\n\r\n" } else { "\r\n" };
    w.write_all(head.as_bytes())
}

fn connection(stream: TcpStream, handle: &(dyn Fn(Request) -> Reply + Send + Sync)) {
    let _ = stream.set_nodelay(true);
    // A client that trickles bytes, or keeps an idle connection, doesn't hold a thread for good.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    let Ok(mut w) = stream.try_clone() else { return };
    let mut r = BufReader::new(stream);
    loop {
        let req = match read_request(&mut r) {
            Ok(Some(req)) => req,
            Ok(None) => return,
            Err(status) => {
                let code = if status == 413 { "too_large" } else { "invalid" };
                let body = format!("{{\"error\":{{\"code\":\"{code}\",\"message\":\"body: the request can't be read, or is over {BODY_MAX} bytes\"}}}}");
                let _ = write_head(&mut w, status, &[("content-type".into(), "application/json".into())], Some(body.len()), true).and_then(|_| w.write_all(body.as_bytes()));
                return;
            }
        };
        let head_only = req.method == "HEAD";
        match handle(req) {
            Reply::Full { status, headers, body } => {
                let sent = write_head(&mut w, status, &headers, Some(body.len()), false).and_then(|_| if head_only { Ok(()) } else { w.write_all(&body) });
                if sent.and_then(|_| w.flush()).is_err() {
                    return;
                }
            }
            Reply::Stream { headers, chunks, ping, gone } => {
                fn send(w: &mut TcpStream, data: &[u8]) -> std::io::Result<()> {
                    w.write_all(format!("{:x}\r\n", data.len()).as_bytes())?;
                    w.write_all(data)?;
                    w.write_all(b"\r\n")?;
                    w.flush()
                }
                let mut streamed = write_head(&mut w, 200, &headers, None, false);
                while streamed.is_ok() {
                    streamed = match chunks.recv_timeout(Duration::from_secs(15)) {
                        Ok(chunk) if chunk.is_empty() => Ok(()),
                        Ok(chunk) => send(&mut w, &chunk),
                        Err(RecvTimeoutError::Timeout) => send(&mut w, &ping),
                        Err(RecvTimeoutError::Disconnected) => break,
                    };
                }
                gone.store(true, Ordering::Relaxed);
                if streamed.is_err() || w.write_all(b"0\r\n\r\n").is_err() {
                    return;
                }
            }
        }
    }
}

/// Serve until the process ends: one thread per connection, each request answered by `handle`.
pub fn serve(listener: TcpListener, handle: impl Fn(Request) -> Reply + Send + Sync + 'static) {
    let handle = Arc::new(handle);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let handle = handle.clone();
            std::thread::spawn(move || connection(stream, &*handle));
        }
    });
}

// ---------- the client ----------

#[derive(Debug)]
pub enum CallError {
    /// Nothing was sent, or nothing took it: the host did not do it.
    Unreachable(String),
    /// Sent, and no answer in time: the host may have done it.
    NoAnswer,
}

/// POST a JSON body to an http:// URL and read the whole answer: its status and body.
pub fn post_json(url: &str, body: &[u8], timeout: Duration) -> Result<(u16, Vec<u8>), CallError> {
    let unreachable = |e: String| CallError::Unreachable(e);
    let rest = url.strip_prefix("http://").ok_or_else(|| unreachable(format!("{url}: only http:// hosts are reached (no TLS in this binary)")))?;
    let (authority, path) = rest.split_once('/').map_or((rest, String::from("/")), |(a, p)| (a, format!("/{p}")));
    let address = if authority.contains(':') { authority.to_string() } else { format!("{authority}:80") };
    let mut last = format!("{authority}: no address");
    let mut stream = None;
    for addr in address.to_socket_addrs().map_err(|e| unreachable(format!("{authority}: {e}")))? {
        match TcpStream::connect_timeout(&addr, timeout.min(Duration::from_secs(10))) {
            Ok(s) => {
                stream = Some(s);
                break;
            }
            Err(e) => last = format!("{addr}: {e}"),
        }
    }
    let mut stream = stream.ok_or_else(|| unreachable(last))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let head = format!("POST {path} HTTP/1.1\r\nhost: {authority}\r\ncontent-type: application/json\r\nconnect-protocol-version: 1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
    stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(body)).map_err(|e| unreachable(e.to_string()))?;
    let mut r = BufReader::new(stream);
    let mut line = String::new();
    // From here the host has the request: no answer is an unknown outcome, not a refusal.
    r.read_line(&mut line).map_err(|_| CallError::NoAnswer)?;
    let status: u16 = line.split_whitespace().nth(1).and_then(|s| s.parse().ok()).ok_or(CallError::NoAnswer)?;
    let (mut length, mut chunked) = (None, false);
    loop {
        let mut h = String::new();
        if r.read_line(&mut h).map_err(|_| CallError::NoAnswer)? == 0 || h.trim_end().is_empty() {
            break;
        }
        if let Some((name, value)) = h.trim_end().split_once(':') {
            match name.to_ascii_lowercase().as_str() {
                "content-length" => length = value.trim().parse::<usize>().ok(),
                "transfer-encoding" => chunked = value.to_ascii_lowercase().contains("chunked"),
                _ => {}
            }
        }
    }
    let mut out = Vec::new();
    if chunked {
        out = read_chunked(&mut r, usize::MAX).map_err(|_| CallError::NoAnswer)?.unwrap_or_default();
    } else if let Some(n) = length {
        out.resize(n, 0);
        r.read_exact(&mut out).map_err(|_| CallError::NoAnswer)?;
    } else {
        r.read_to_end(&mut out).map_err(|_| CallError::NoAnswer)?;
    }
    Ok((status, out))
}
