//! Small pure helpers: JSON written the way JavaScript writes it, durations, equality, secrets.
//! The journal is compared with the TypeScript core's byte for byte, so numbers and key order follow JS here.
use serde::Serialize;
use serde_json::ser::CompactFormatter;
use serde_json::{Map, Value};
use std::io;

pub type Obj = Map<String, Value>;

/// The one error type: the engine's (`not_found`, `invalid`, `conflict`) and the store's.
#[derive(Clone, Debug, PartialEq)]
pub enum Error {
    NotFound(String),
    Invalid(String),
    Conflict(String),
    /// A store's append found the journal at `actual`, not `expected`: another writer got there first.
    JournalConflict {
        run: String,
        expected: u64,
        actual: u64,
    },
    Store(String),
    /// The call's transaction is worked out but not written: it took limiter slots the limiter couldn't give inside
    /// the call (`Limiter::asks`). `Engine::asked` says which; `Engine::grant` writes it, or says to call again.
    Parked,
}
pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Error::NotFound(_) => "not_found",
            Error::Invalid(_) => "invalid",
            Error::Conflict(_) | Error::JournalConflict { .. } => "conflict",
            Error::Parked => "busy",
            Error::Store(_) => "internal",
        }
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::NotFound(m) | Error::Invalid(m) | Error::Conflict(m) | Error::Store(m) => f.write_str(m),
            Error::Parked => f.write_str("the run's last call is waiting for its limiter slots"),
            Error::JournalConflict { run, expected, actual } => write!(f, "journal of {run} is at {actual}, not {expected}"),
        }
    }
}
impl std::error::Error for Error {}

// ---------- JSON as JavaScript writes it ----------

/// Number.prototype.toString: whole numbers with no fraction, exponents as "1e+21" and "1e-7".
pub fn js_num(x: f64) -> String {
    if x == 0.0 || !x.is_finite() {
        return if x.is_finite() { "0".into() } else { "null".into() };
    }
    let a = x.abs();
    if (1e-6..1e21).contains(&a) {
        return format!("{x}");
    }
    let s = format!("{x:e}");
    match s.split_once('e') {
        Some((m, e)) if !e.starts_with('-') => format!("{m}e+{e}"),
        _ => s,
    }
}

struct JsFmt;
use serde_json::ser::Formatter;
impl Formatter for JsFmt {
    fn write_f64<W: ?Sized + io::Write>(&mut self, w: &mut W, v: f64) -> io::Result<()> {
        if v.fract() == 0.0 && v.abs() < 9e15 {
            return CompactFormatter.write_i64(w, v as i64); // every entry's `at`: no float formatting, nothing allocated
        }
        w.write_all(js_num(v).as_bytes())
    }
    fn write_u64<W: ?Sized + io::Write>(&mut self, w: &mut W, v: u64) -> io::Result<()> {
        if v > 1 << 53 {
            w.write_all(js_num(v as f64).as_bytes())
        } else {
            CompactFormatter.write_u64(w, v)
        }
    }
    fn write_i64<W: ?Sized + io::Write>(&mut self, w: &mut W, v: i64) -> io::Result<()> {
        if v.unsigned_abs() > 1 << 53 {
            w.write_all(js_num(v as f64).as_bytes())
        } else {
            CompactFormatter.write_i64(w, v)
        }
    }
}

pub(crate) fn write_json<T: Serialize + ?Sized>(v: &T, out: &mut Vec<u8>) {
    v.serialize(&mut serde_json::Serializer::with_formatter(out, JsFmt)).expect("JSON");
}
/// A text as JSON. One with nothing to escape (an id, a key, a port) is copied whole.
pub(crate) fn write_text(text: &str, out: &mut Vec<u8>) {
    let plain = !text.bytes().fold(false, |escape, b| escape | (b < 0x20) | (b == b'"') | (b == b'\\'));
    if plain {
        out.push(b'"');
        out.extend_from_slice(text.as_bytes());
        out.push(b'"');
    } else {
        write_json(text, out);
    }
}

/// `a` + `sep` + `b`, without the formatting machinery: ids and keys are built on every step.
pub fn join(a: &str, sep: &str, b: &str) -> String {
    let mut out = String::with_capacity(a.len() + sep.len() + b.len());
    out.push_str(a);
    out.push_str(sep);
    out.push_str(b);
    out
}

/// JSON.stringify.
pub fn to_json<T: Serialize + ?Sized>(v: &T) -> String {
    let mut out = Vec::with_capacity(128);
    write_json(v, &mut out);
    String::from_utf8(out).expect("utf8")
}

// ---------- maps the engine keeps for itself ----------

/// FxHash (rustc's): a few instructions a word, where SipHash is the cost of every lookup. Not proof against chosen
/// keys; the keys here are step ids, node ids and step numbers, all the run's own.
#[derive(Clone, Copy, Default)]
pub struct Fx(u64);
impl Fx {
    fn add(&mut self, word: u64) {
        self.0 = (self.0.rotate_left(5) ^ word).wrapping_mul(0x517c_c1b7_2722_0a95);
    }
}
impl std::hash::Hasher for Fx {
    fn write(&mut self, bytes: &[u8]) {
        let mut chunks = bytes.chunks_exact(8);
        for c in &mut chunks {
            self.add(u64::from_le_bytes(c.try_into().expect("8 bytes")));
        }
        let rest = chunks.remainder();
        if !rest.is_empty() {
            let mut last = [0u8; 8];
            last[..rest.len()].copy_from_slice(rest);
            self.add(u64::from_le_bytes(last));
        }
    }
    fn write_u8(&mut self, n: u8) {
        self.add(n as u64);
    }
    fn write_u32(&mut self, n: u32) {
        self.add(n as u64);
    }
    fn write_u64(&mut self, n: u64) {
        self.add(n);
    }
    fn write_usize(&mut self, n: usize) {
        self.add(n as u64);
    }
    /// Mixed once more: a table takes a hash's low bits for the slot (its low 32 on wasm), and Fx's are its weakest.
    fn finish(&self) -> u64 {
        let h = (self.0 ^ (self.0 >> 32)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        h ^ (h >> 29)
    }
}
pub type FastMap<K, V> = std::collections::HashMap<K, V, std::hash::BuildHasherDefault<Fx>>;
pub type FastSet<K> = std::collections::HashSet<K, std::hash::BuildHasherDefault<Fx>>;

/// String(v), for messages: `undefined` for a missing value, lists joined with commas.
pub fn js_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => js_num(n.as_f64().unwrap_or(0.0)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(Some(x)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

fn index_key(k: &str) -> Option<u32> {
    if k.is_empty() || k.len() > 10 || (k.len() > 1 && k.starts_with('0')) || !k.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    k.parse::<u32>().ok().filter(|n| *n < u32::MAX)
}

/// A JS object lists its whole-number keys first, in number order: put one object's keys in that order.
pub fn js_key_order(o: &mut Obj) {
    if !o.keys().any(|k| index_key(k).is_some()) {
        return;
    }
    let mut nums: Vec<(u32, String, Value)> = Vec::new();
    let mut rest: Vec<(String, Value)> = Vec::new();
    for (k, v) in std::mem::take(o) {
        match index_key(&k) {
            Some(n) => nums.push((n, k, v)),
            None => rest.push((k, v)),
        }
    }
    nums.sort_by_key(|x| x.0);
    o.extend(nums.into_iter().map(|(_, k, v)| (k, v)).chain(rest));
}

/// What JSON.parse gives: every object's keys in JS order, at any depth.
pub fn js_normalise(v: &mut Value) {
    match v {
        Value::Array(a) => a.iter_mut().for_each(js_normalise),
        Value::Object(o) => {
            js_key_order(o);
            o.values_mut().for_each(js_normalise);
        }
        _ => {}
    }
}

pub fn parse_js(text: &str) -> Result<Value> {
    let mut v: Value = serde_json::from_str(text).map_err(|e| Error::Invalid(format!("not JSON: {e}")))?;
    js_normalise(&mut v);
    Ok(v)
}

/// Math.round.
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// "30s", "1.5s", "5m", "366d" -> ms.
pub fn parse_duration(v: Option<&Value>) -> Option<f64> {
    let text = v?.as_str()?;
    let digits = text.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    let unit = match &text[digits.len()..] {
        "ms" => 1.0,
        "s" => 1000.0,
        "m" => 60_000.0,
        "h" => 3_600_000.0,
        "d" => 86_400_000.0,
        _ => return None,
    };
    let (whole, frac) = digits.split_once('.').unwrap_or((digits, "0"));
    let all_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !all_digits(whole) || !all_digits(frac) {
        return None;
    }
    Some(js_round(digits.parse::<f64>().ok()? * unit))
}
pub fn duration_ms(text: &str) -> Option<f64> {
    parse_duration(Some(&Value::String(text.into())))
}

pub const MAX_WAIT_MS: f64 = 366.0 * 86_400_000.0;

/// Date.parse for RFC 3339 texts ("2026-01-01", "2026-01-01T10:00:00.5+08:00"); a time with no zone is read as UTC.
pub fn date_parse(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    let n = |from: usize, to: usize| -> Option<f64> {
        let part = s.get(from..to)?;
        if part.bytes().all(|c| c.is_ascii_digit()) {
            part.parse::<f64>().ok()
        } else {
            None
        }
    };
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let (y, m, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    if !(1.0..=12.0).contains(&m) || !(1.0..=31.0).contains(&d) {
        return None;
    }
    // Days from 1970-01-01 (Howard Hinnant's days_from_civil).
    let yy = if m <= 2.0 { y - 1.0 } else { y };
    let era = (yy / 400.0).floor();
    let yoe = yy - era * 400.0;
    let doy = ((153.0 * (if m > 2.0 { m - 3.0 } else { m + 9.0 }) + 2.0) / 5.0).floor() + d - 1.0;
    let doe = yoe * 365.0 + (yoe / 4.0).floor() - (yoe / 100.0).floor() + doy;
    let mut ms = (era * 146_097.0 + doe - 719_468.0) * 86_400_000.0;
    if b.len() == 10 {
        return Some(ms);
    }
    if !matches!(b[10], b'T' | b't' | b' ') || b.len() < 16 || b[13] != b':' {
        return None;
    }
    ms += n(11, 13)? * 3_600_000.0 + n(14, 16)? * 60_000.0;
    let mut at = 16;
    if b.get(at) == Some(&b':') {
        ms += n(at + 1, at + 3)? * 1000.0;
        at += 3;
        if b.get(at) == Some(&b'.') {
            let end = at + 1 + b[at + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
            ms += (format!("0{}", s.get(at..end)?).parse::<f64>().ok()? * 1000.0).floor();
            at = end;
        }
    }
    match b.get(at) {
        None => Some(ms),
        Some(b'Z' | b'z') if at + 1 == b.len() => Some(ms),
        Some(sign @ (b'+' | b'-')) if at + 6 == b.len() && b[at + 3] == b':' => {
            let off = n(at + 1, at + 3)? * 3_600_000.0 + n(at + 4, at + 6)? * 60_000.0;
            Some(if *sign == b'+' { ms - off } else { ms + off })
        }
        _ => None,
    }
}

pub fn deep_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| deep_equal(p, q)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, p)| y.get(k).is_some_and(|q| deep_equal(p, q))),
        _ => a == b,
    }
}

/// A signal matches when every key of `where` is in the payload with a deeply equal value.
pub fn contains(payload: Option<&Value>, wher: Option<&Value>) -> bool {
    let has = |k: &str, v: &Value| matches!(payload, Some(Value::Object(p)) if p.get(k).is_some_and(|x| deep_equal(x, v)));
    match wher {
        Some(Value::Object(w)) => w.iter().all(|(k, v)| has(k, v)),
        // Not the contract's shape, but JS walks these too (`for k in where`): a list by its indexes, a text by its letters.
        Some(Value::Array(w)) => w.iter().enumerate().all(|(i, v)| has(&i.to_string(), v)),
        Some(Value::String(w)) => w.encode_utf16().enumerate().all(|(i, c)| has(&i.to_string(), &String::from_utf16(&[c]).map_or(Value::Null, Value::String))),
        _ => true,
    }
}

/// `v[key]` of an object with few keys (a node, a wire), by walking them: cheaper than hashing the key.
pub fn field<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    let o = v.as_object()?;
    if o.len() > 8 {
        return o.get(key);
    }
    o.iter().find(|(k, _)| *k == key).map(|(_, v)| v)
}

pub fn is_blob_ref(v: &Value) -> bool {
    let Value::Object(o) = v else { return false };
    o.len() == 2 && o.get("bytes").is_some_and(Value::is_number) && o.get("blob").and_then(Value::as_str).is_some_and(|b| b.starts_with("sha256:"))
}

fn js_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.encode_utf16().count()
    }
}

/// The characters JSON writes for a number (`String(v).length` in JS). A serde number is always finite.
fn num_len(n: &serde_json::Number) -> usize {
    let digits = |mut u: u64| {
        let mut d = 1;
        while u >= 10 {
            u /= 10;
            d += 1;
        }
        d
    };
    if let Some(u) = n.as_u64() {
        digits(u)
    } else if let Some(i) = n.as_i64() {
        1 + digits(i.unsigned_abs())
    } else {
        n.as_f64().map_or(4, |f| js_num(f).len())
    }
}

/// The TypeScript core's `roughChars`, to the letter (texts in UTF-16 units, a number as the characters JSON writes
/// for it): what is a blob follows it.
pub fn rough_chars(v: &Value, stop: usize) -> usize {
    match v {
        Value::Null | Value::Bool(_) => 4,
        Value::Number(n) => num_len(n),
        Value::String(s) => js_len(s) + 2,
        Value::Array(a) => {
            let mut n = 2;
            for x in a {
                n += rough_chars(x, stop.saturating_sub(n));
                if n > stop {
                    break;
                }
            }
            n
        }
        Value::Object(o) => {
            let mut n = 2;
            for (k, x) in o {
                n += js_len(k) + 3 + rough_chars(x, stop.saturating_sub(n));
                if n > stop {
                    break;
                }
            }
            n
        }
    }
}

/// Is this value's JSON over `limit` bytes? (As the TypeScript core decides it.)
pub fn json_over(v: &Value, limit: usize) -> bool {
    // chars is a lower bound on bytes; 6 × chars an upper bound (a control character or half a surrogate pair is
    // written as \u0001, 6 bytes for one character; any other character is at most 3 bytes of UTF-8).
    let chars = rough_chars(v, limit + 1);
    chars > limit || (chars * 6 > limit && to_json(v).len() > limit)
}

/// `a < b` as JS compares texts: by UTF-16 code unit.
pub fn js_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

// ---------- secrets ----------

const SECRET_WORDS: [&str; 14] = ["secret", "secrets", "token", "tokens", "password", "passwords", "passwd", "key", "keys", "apikey", "apikeys", "authorization", "credential", "credentials"];

/// A key "named like" a secret: one of its words (split at _ - . space and camelCase) is secret, token, key…
pub fn is_secret_name(name: &str) -> bool {
    let c: Vec<char> = name.chars().collect();
    let mut spaced = String::with_capacity(name.len() + 4);
    for i in 0..c.len() {
        let up = c[i].is_ascii_uppercase();
        let after_lower = i > 0 && (c[i - 1].is_ascii_lowercase() || c[i - 1].is_ascii_digit());
        let ends_caps = i > 0 && c[i - 1].is_ascii_uppercase() && c.get(i + 1).is_some_and(|n| n.is_ascii_lowercase());
        if up && (after_lower || ends_caps) {
            spaced.push(' ');
        }
        spaced.push(c[i]);
    }
    spaced.to_lowercase().split(|ch: char| !(ch.is_ascii_lowercase() || ch.is_ascii_digit())).any(|w| SECRET_WORDS.contains(&w))
}

pub const REMOVED: &str = "[removed]";

/// A copy with every value under a secret-named key replaced, at any depth.
pub fn redact(v: &Value) -> Value {
    match v {
        Value::Array(a) => Value::Array(a.iter().map(redact).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), if is_secret_name(k) { REMOVED.into() } else { redact(x) })).collect()),
        _ => v.clone(),
    }
}
