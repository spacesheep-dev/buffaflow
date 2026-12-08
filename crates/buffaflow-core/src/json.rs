//! JSON as the engine needs it and as JavaScript writes it: a value, an object that keeps its keys in the order they
//! were put, a reader and a writer. It stands where serde and serde_json stood, with the part of their names the
//! rest of the code uses (`Value`, `Map`, `json!`, `from_str`, `to_value`), so that a wasm module carries one small
//! reader and writer and no derived ones.
//!
//! Numbers are f64, as JavaScript's are, and are written as `Number.prototype.toString` writes them.
use std::borrow::Cow;
use std::fmt;
use std::rc::Rc;

// ---------- the value ----------

/// A JSON number: an f64, never NaN or infinite.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Number(f64);
impl Number {
    pub fn from_f64(n: f64) -> Option<Number> {
        n.is_finite().then_some(Number(n))
    }
    pub fn as_f64(&self) -> Option<f64> {
        Some(self.0)
    }
    /// A whole number that a u64 holds.
    pub fn as_u64(&self) -> Option<u64> {
        (self.0 >= 0.0 && self.0.fract() == 0.0 && self.0 < 18_446_744_073_709_551_616.0).then_some(self.0 as u64)
    }
    pub fn as_i64(&self) -> Option<i64> {
        (self.0.fract() == 0.0 && self.0.abs() < 9_223_372_036_854_775_808.0).then_some(self.0 as i64)
    }
    pub fn is_u64(&self) -> bool {
        self.as_u64().is_some()
    }
    pub fn is_i64(&self) -> bool {
        self.as_i64().is_some()
    }
    pub fn is_f64(&self) -> bool {
        self.0.fract() != 0.0
    }
}
macro_rules! number_from {
    ($($t:ty)*) => {$(
        impl From<$t> for Number {
            fn from(n: $t) -> Number {
                Number(n as f64)
            }
        }
        impl From<$t> for Value {
            fn from(n: $t) -> Value {
                Value::Number(Number(n as f64))
            }
        }
        impl ToJson for $t {
            fn to_value(&self) -> Value {
                Value::Number(Number(*self as f64))
            }
            fn write_json(&self, out: &mut Vec<u8>) {
                write_number(*self as f64, out)
            }
        }
        impl FromJson for $t {
            fn from_value(v: Value) -> Result<$t> {
                match &v {
                    // A number past the type's end is cast to its end, and 2^64 as f64 is that end again: refused by its size.
                    Value::Number(n) if n.0 == (n.0 as $t) as f64 && ((n.0 as $t) != <$t>::MAX || n.0 < 9.2e18) => Ok(n.0 as $t),
                    _ => Err(Error::wrong(&v, "a whole number")),
                }
            }
        }
        impl PartialEq<$t> for Value {
            fn eq(&self, other: &$t) -> bool {
                matches!(self, Value::Number(n) if n.0 == *other as f64)
            }
        }
    )*};
}
number_from!(u8 u16 u32 u64 usize i8 i16 i32 i64 isize);
impl From<f64> for Value {
    /// NaN and the infinities are null, as JSON.stringify writes them.
    fn from(n: f64) -> Value {
        Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}
impl ToJson for f64 {
    fn to_value(&self) -> Value {
        Value::from(*self)
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        write_number(*self, out)
    }
}
impl FromJson for f64 {
    fn from_value(v: Value) -> Result<f64> {
        v.as_f64().ok_or_else(|| Error::wrong(&v, "a number"))
    }
}
impl PartialEq<f64> for Value {
    fn eq(&self, other: &f64) -> bool {
        matches!(self, Value::Number(n) if n.0 == *other)
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Value {
    #[default]
    Null,
    Bool(bool),
    Number(Number),
    String(String),
    Array(Vec<Value>),
    Object(Map),
}

static NULL: Value = Value::Null;

impl Value {
    pub fn is_null(&self) -> bool {
        matches!(self, Value::Null)
    }
    pub fn is_boolean(&self) -> bool {
        matches!(self, Value::Bool(_))
    }
    pub fn is_number(&self) -> bool {
        matches!(self, Value::Number(_))
    }
    pub fn is_string(&self) -> bool {
        matches!(self, Value::String(_))
    }
    pub fn is_array(&self) -> bool {
        matches!(self, Value::Array(_))
    }
    pub fn is_object(&self) -> bool {
        matches!(self, Value::Object(_))
    }
    pub fn is_u64(&self) -> bool {
        self.as_u64().is_some()
    }
    pub fn is_i64(&self) -> bool {
        self.as_i64().is_some()
    }
    pub fn as_null(&self) -> Option<()> {
        self.is_null().then_some(())
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Value::Bool(b) => Some(*b),
            _ => None,
        }
    }
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Value::Number(n) => Some(n.0),
            _ => None,
        }
    }
    pub fn as_u64(&self) -> Option<u64> {
        match self {
            Value::Number(n) => n.as_u64(),
            _ => None,
        }
    }
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Value::Number(n) => n.as_i64(),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::String(s) => Some(s),
            _ => None,
        }
    }
    pub fn as_array(&self) -> Option<&Vec<Value>> {
        match self {
            Value::Array(a) => Some(a),
            _ => None,
        }
    }
    pub fn as_array_mut(&mut self) -> Option<&mut Vec<Value>> {
        match self {
            Value::Array(a) => Some(a),
            _ => None,
        }
    }
    pub fn as_object(&self) -> Option<&Map> {
        match self {
            Value::Object(o) => Some(o),
            _ => None,
        }
    }
    pub fn as_object_mut(&mut self) -> Option<&mut Map> {
        match self {
            Value::Object(o) => Some(o),
            _ => None,
        }
    }
    /// A key of an object or a place in a list. None: not there, or not that kind of value.
    pub fn get<I: At>(&self, at: I) -> Option<&Value> {
        at.of(self)
    }
    pub fn get_mut<I: At>(&mut self, at: I) -> Option<&mut Value> {
        at.of_mut(self)
    }
    /// The value, leaving null in its place.
    pub fn take(&mut self) -> Value {
        std::mem::take(self)
    }
}

/// What a value is indexed by: a key or a place.
pub trait At {
    fn of(self, v: &Value) -> Option<&Value>;
    fn of_mut(self, v: &mut Value) -> Option<&mut Value>;
    /// For `v[at] = …`: an object gains the key, null becomes an object; anything else panics, as serde_json's does.
    fn or_put(self, v: &mut Value) -> &mut Value;
}
impl At for &str {
    fn of(self, v: &Value) -> Option<&Value> {
        v.as_object()?.get(self)
    }
    fn of_mut(self, v: &mut Value) -> Option<&mut Value> {
        v.as_object_mut()?.get_mut(self)
    }
    fn or_put(self, v: &mut Value) -> &mut Value {
        if v.is_null() {
            *v = Value::Object(Map::new());
        }
        match v {
            Value::Object(o) => o.slot(self),
            _ => panic!("cannot put key {self:?} in a JSON value that is no object"),
        }
    }
}
impl At for &String {
    fn of(self, v: &Value) -> Option<&Value> {
        self.as_str().of(v)
    }
    fn of_mut(self, v: &mut Value) -> Option<&mut Value> {
        self.as_str().of_mut(v)
    }
    fn or_put(self, v: &mut Value) -> &mut Value {
        self.as_str().or_put(v)
    }
}
impl At for &&str {
    fn of(self, v: &Value) -> Option<&Value> {
        (*self).of(v)
    }
    fn of_mut(self, v: &mut Value) -> Option<&mut Value> {
        (*self).of_mut(v)
    }
    fn or_put(self, v: &mut Value) -> &mut Value {
        (*self).or_put(v)
    }
}
impl At for usize {
    fn of(self, v: &Value) -> Option<&Value> {
        v.as_array()?.get(self)
    }
    fn of_mut(self, v: &mut Value) -> Option<&mut Value> {
        v.as_array_mut()?.get_mut(self)
    }
    fn or_put(self, v: &mut Value) -> &mut Value {
        self.of_mut(v).expect("a place in a JSON list")
    }
}
impl<I: At> std::ops::Index<I> for Value {
    type Output = Value;
    /// Null when there is nothing there, as serde_json's.
    fn index(&self, at: I) -> &Value {
        at.of(self).unwrap_or(&NULL)
    }
}
impl<I: At> std::ops::IndexMut<I> for Value {
    fn index_mut(&mut self, at: I) -> &mut Value {
        at.or_put(self)
    }
}

impl PartialEq<str> for Value {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == Some(other)
    }
}
impl PartialEq<&str> for Value {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == Some(*other)
    }
}
impl PartialEq<String> for Value {
    fn eq(&self, other: &String) -> bool {
        self.as_str() == Some(other.as_str())
    }
}
impl PartialEq<bool> for Value {
    fn eq(&self, other: &bool) -> bool {
        self.as_bool() == Some(*other)
    }
}
impl From<bool> for Value {
    fn from(b: bool) -> Value {
        Value::Bool(b)
    }
}
impl From<&str> for Value {
    fn from(s: &str) -> Value {
        Value::String(s.to_string())
    }
}
impl From<String> for Value {
    fn from(s: String) -> Value {
        Value::String(s)
    }
}
impl From<&String> for Value {
    fn from(s: &String) -> Value {
        Value::String(s.clone())
    }
}
impl From<Map> for Value {
    fn from(o: Map) -> Value {
        Value::Object(o)
    }
}
impl<T: Into<Value>> From<Vec<T>> for Value {
    fn from(list: Vec<T>) -> Value {
        Value::Array(list.into_iter().map(Into::into).collect())
    }
}
impl<T: Into<Value>> From<Option<T>> for Value {
    fn from(v: Option<T>) -> Value {
        v.map_or(Value::Null, Into::into)
    }
}
impl<T: Into<Value>> FromIterator<T> for Value {
    fn from_iter<I: IntoIterator<Item = T>>(iter: I) -> Value {
        Value::Array(iter.into_iter().map(Into::into).collect())
    }
}
/// Compact JSON, as `to_string` gives.
impl fmt::Display for Value {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&to_string(self))
    }
}

// ---------- the object ----------

/// Past this many keys an object keeps a table of where they are; up to it, a key is found by looking at each.
const SMALL: usize = 12;

/// An object: its keys in the order they were first put, as a JavaScript object keeps its text keys.
#[derive(Clone, Default)]
pub struct Map {
    entries: Vec<(String, Value)>,
    /// For a big object: open addressing over `entries`, a slot holding a place + 1 (0: empty). Twice the keys, at least.
    table: Option<Box<Vec<u32>>>,
}

fn hash(key: &str) -> usize {
    // FNV-1a, mixed once more: the table takes its low bits.
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in key.bytes() {
        h = (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3);
    }
    (h ^ (h >> 29)) as usize
}

impl Map {
    pub fn new() -> Map {
        Map::default()
    }
    pub fn with_capacity(n: usize) -> Map {
        Map { entries: Vec::with_capacity(n), table: None }
    }
    pub fn len(&self) -> usize {
        self.entries.len()
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    fn place(&self, key: &str) -> Option<usize> {
        let Some(table) = &self.table else { return self.entries.iter().position(|e| e.0 == key) };
        let mask = table.len() - 1;
        let mut at = hash(key) & mask;
        loop {
            match table[at] {
                0 => return None,
                n if self.entries[n as usize - 1].0 == key => return Some(n as usize - 1),
                _ => at = (at + 1) & mask,
            }
        }
    }
    fn index(&mut self) {
        if self.entries.len() <= SMALL {
            self.table = None;
            return;
        }
        let size = (self.entries.len() * 4).next_power_of_two();
        let mut table = vec![0u32; size];
        for (i, e) in self.entries.iter().enumerate() {
            let mut at = hash(&e.0) & (size - 1);
            while table[at] != 0 {
                at = (at + 1) & (size - 1);
            }
            table[at] = i as u32 + 1;
        }
        self.table = Some(Box::new(table));
    }
    fn pushed(&mut self) {
        let n = self.entries.len();
        match &mut self.table {
            Some(table) if n * 2 <= table.len() => {
                let mask = table.len() - 1;
                let mut at = hash(&self.entries[n - 1].0) & mask;
                while table[at] != 0 {
                    at = (at + 1) & mask;
                }
                table[at] = n as u32;
            }
            Some(_) => self.index(),
            None if n > SMALL => self.index(),
            None => {}
        }
    }
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.place(key).map(|i| &self.entries[i].1)
    }
    pub fn get_mut(&mut self, key: &str) -> Option<&mut Value> {
        self.place(key).map(|i| &mut self.entries[i].1)
    }
    pub fn contains_key(&self, key: &str) -> bool {
        self.place(key).is_some()
    }
    /// A key put again keeps its place and takes the new value.
    pub fn insert(&mut self, key: String, value: Value) -> Option<Value> {
        match self.place(&key) {
            Some(i) => Some(std::mem::replace(&mut self.entries[i].1, value)),
            None => {
                self.entries.push((key, value));
                self.pushed();
                None
            }
        }
    }
    /// A key the reader has just read: the same as `insert`, with nothing given back.
    fn put(&mut self, key: Cow<str>, value: Value) {
        match self.place(&key) {
            Some(i) => self.entries[i].1 = value,
            None => {
                self.entries.push((key.into_owned(), value));
                self.pushed();
            }
        }
    }
    /// The key's value, put as null if it isn't there.
    fn slot(&mut self, key: &str) -> &mut Value {
        let at = match self.place(key) {
            Some(i) => i,
            None => {
                self.entries.push((key.to_string(), Value::Null));
                self.pushed();
                self.entries.len() - 1
            }
        };
        &mut self.entries[at].1
    }
    /// The last key takes the removed one's place (serde_json's `remove` with its order kept did the same).
    pub fn remove(&mut self, key: &str) -> Option<Value> {
        self.swap_remove(key)
    }
    pub fn swap_remove(&mut self, key: &str) -> Option<Value> {
        let i = self.place(key)?;
        let (_, value) = self.entries.swap_remove(i);
        self.index();
        Some(value)
    }
    /// The keys after it move up one: the order of the rest is kept.
    pub fn shift_remove(&mut self, key: &str) -> Option<Value> {
        let i = self.place(key)?;
        let (_, value) = self.entries.remove(i);
        self.index();
        Some(value)
    }
    pub fn retain(&mut self, mut keep: impl FnMut(&String, &mut Value) -> bool) {
        self.entries.retain_mut(|e| keep(&e.0, &mut e.1));
        self.index();
    }
    pub fn clear(&mut self) {
        self.entries.clear();
        self.table = None;
    }
    pub fn iter(&self) -> impl DoubleEndedIterator<Item = (&String, &Value)> + ExactSizeIterator + Clone {
        self.entries.iter().map(|e| (&e.0, &e.1))
    }
    pub fn iter_mut(&mut self) -> impl DoubleEndedIterator<Item = (&String, &mut Value)> + ExactSizeIterator {
        self.entries.iter_mut().map(|e| (&e.0, &mut e.1))
    }
    pub fn keys(&self) -> impl DoubleEndedIterator<Item = &String> + ExactSizeIterator + Clone {
        self.entries.iter().map(|e| &e.0)
    }
    pub fn values(&self) -> impl DoubleEndedIterator<Item = &Value> + ExactSizeIterator + Clone {
        self.entries.iter().map(|e| &e.1)
    }
    pub fn values_mut(&mut self) -> impl DoubleEndedIterator<Item = &mut Value> + ExactSizeIterator {
        self.entries.iter_mut().map(|e| &mut e.1)
    }
}
/// The same keys with the same values, in any order.
impl PartialEq for Map {
    fn eq(&self, other: &Map) -> bool {
        self.len() == other.len() && self.entries.iter().all(|(k, v)| other.get(k) == Some(v))
    }
}
impl fmt::Debug for Map {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.debug_map().entries(self.iter()).finish()
    }
}
impl std::ops::Index<&str> for Map {
    type Output = Value;
    fn index(&self, key: &str) -> &Value {
        self.get(key).unwrap_or(&NULL)
    }
}
impl IntoIterator for Map {
    type Item = (String, Value);
    type IntoIter = std::vec::IntoIter<(String, Value)>;
    fn into_iter(self) -> Self::IntoIter {
        self.entries.into_iter()
    }
}
impl<'a> IntoIterator for &'a Map {
    type Item = (&'a String, &'a Value);
    type IntoIter = std::iter::Map<std::slice::Iter<'a, (String, Value)>, fn(&'a (String, Value)) -> (&'a String, &'a Value)>;
    fn into_iter(self) -> Self::IntoIter {
        self.entries.iter().map(|e| (&e.0, &e.1))
    }
}
impl Extend<(String, Value)> for Map {
    fn extend<I: IntoIterator<Item = (String, Value)>>(&mut self, iter: I) {
        for (k, v) in iter {
            self.insert(k, v);
        }
    }
}
impl FromIterator<(String, Value)> for Map {
    fn from_iter<I: IntoIterator<Item = (String, Value)>>(iter: I) -> Map {
        let mut map = Map::new();
        map.extend(iter);
        map
    }
}

// ---------- errors ----------

/// What was wrong with a text or a value, in words.
#[derive(Clone, Debug, PartialEq)]
pub struct Error(pub String);
impl Error {
    pub fn custom(message: impl fmt::Display) -> Error {
        Error(message.to_string())
    }
    pub fn missing(field: &str) -> Error {
        Error(format!("missing field `{field}`"))
    }
    /// A value of the wrong kind, said as serde says it.
    pub fn wrong(v: &Value, expected: &str) -> Error {
        let found = match v {
            Value::Null => "null".to_string(),
            Value::Bool(b) => format!("boolean `{b}`"),
            Value::Number(n) => format!("number `{}`", to_string(&Value::Number(*n))),
            Value::String(s) => format!("string {s:?}"),
            Value::Array(_) => "sequence".to_string(),
            Value::Object(_) => "map".to_string(),
        };
        Error(format!("invalid type: {found}, expected {expected}"))
    }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Error {}
pub type Result<T> = std::result::Result<T, Error>;

// ---------- reading ----------

/// Lists and objects nested deeper than this are refused (serde_json's limit): the reader calls itself.
const MAX_DEPTH: u32 = 128;

/// A reader over one text. `value` reads any value; the rest are its parts, for a reader that knows what comes (a
/// journal line's fields, in the order the engine writes them).
pub struct Reader<'a> {
    text: &'a str,
    bytes: &'a [u8],
    at: usize,
    depth: u32,
}
impl<'a> Reader<'a> {
    pub fn new(text: &'a str) -> Reader<'a> {
        Reader { text, bytes: text.as_bytes(), at: 0, depth: 0 }
    }
    fn fail<T>(&self, what: &str) -> Result<T> {
        // Line and column, as serde_json's errors have them.
        let before = &self.bytes[..self.at.min(self.bytes.len())];
        let line = before.iter().filter(|b| **b == b'\n').count() + 1;
        let column = before.iter().rev().take_while(|b| **b != b'\n').count();
        Err(Error(format!("{what} at line {line} column {column}")))
    }
    pub fn ws(&mut self) {
        while let Some(b' ' | b'\n' | b'\t' | b'\r') = self.bytes.get(self.at) {
            self.at += 1;
        }
    }
    /// The next byte that isn't white space, not taken.
    pub fn peek(&mut self) -> Option<u8> {
        self.ws();
        self.bytes.get(self.at).copied()
    }
    /// Take `b`, after any white space. False: something else is there.
    pub fn eat(&mut self, b: u8) -> bool {
        if self.peek() == Some(b) {
            self.at += 1;
            true
        } else {
            false
        }
    }
    /// Take exactly these bytes, with no white space before them. False: nothing is taken.
    pub fn eat_all(&mut self, bytes: &[u8]) -> bool {
        if self.bytes[self.at..].starts_with(bytes) {
            self.at += bytes.len();
            true
        } else {
            false
        }
    }
    pub fn expect(&mut self, b: u8) -> Result<()> {
        if self.eat(b) {
            return Ok(());
        }
        match self.bytes.get(self.at) {
            None => self.fail("EOF while parsing a value"),
            Some(_) => {
                self.at += 1;
                self.fail(&format!("expected `{}`", b as char))
            }
        }
    }
    /// Nothing but white space is left.
    pub fn end(&mut self) -> Result<()> {
        match self.peek() {
            None => Ok(()),
            Some(_) => {
                self.at += 1;
                self.fail("trailing characters")
            }
        }
    }
    /// Where the reader is, to come back to with `rewind`.
    pub fn mark(&self) -> usize {
        self.at
    }
    pub fn rewind(&mut self, mark: usize) {
        self.at = mark;
    }

    /// A string: borrowed from the text when it has no escapes.
    pub fn string(&mut self) -> Result<Cow<'a, str>> {
        if !self.eat(b'"') {
            self.at += (self.at < self.bytes.len()) as usize;
            return self.fail("expected a string");
        }
        let start = self.at;
        loop {
            match self.bytes.get(self.at) {
                Some(b'"') => {
                    let s = &self.text[start..self.at];
                    self.at += 1;
                    return Ok(Cow::Borrowed(s));
                }
                Some(b'\\') => break,
                Some(b) if *b < 0x20 => {
                    self.at += 1;
                    return self.fail("control character (\\u0000-\\u001F) found while parsing a string");
                }
                Some(_) => self.at += 1,
                None => return self.fail("EOF while parsing a string"),
            }
        }
        let mut out = String::with_capacity(self.at - start + 16);
        out.push_str(&self.text[start..self.at]);
        loop {
            let from = self.at;
            while let Some(b) = self.bytes.get(self.at) {
                if *b == b'"' || *b == b'\\' || *b < 0x20 {
                    break;
                }
                self.at += 1;
            }
            out.push_str(&self.text[from..self.at]);
            match self.bytes.get(self.at) {
                Some(b'"') => {
                    self.at += 1;
                    return Ok(Cow::Owned(out));
                }
                Some(b'\\') => {
                    self.at += 1;
                    let Some(e) = self.bytes.get(self.at).copied() else { return self.fail("EOF while parsing a string") };
                    self.at += 1;
                    match e {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let first = self.hex4()?;
                            let code = match first {
                                0xD800..=0xDBFF => {
                                    if !self.eat_all(b"\\u") {
                                        return self.fail("unexpected end of hex escape");
                                    }
                                    let second = self.hex4()?;
                                    if !(0xDC00..=0xDFFF).contains(&second) {
                                        return self.fail("lone leading surrogate in hex escape");
                                    }
                                    0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00)
                                }
                                0xDC00..=0xDFFF => return self.fail("lone leading surrogate in hex escape"),
                                c => c,
                            };
                            match char::from_u32(code) {
                                Some(c) => out.push(c),
                                None => return self.fail("invalid unicode code point"),
                            }
                        }
                        _ => return self.fail("invalid escape"),
                    }
                }
                Some(_) => {
                    self.at += 1;
                    return self.fail("control character (\\u0000-\\u001F) found while parsing a string");
                }
                None => return self.fail("EOF while parsing a string"),
            }
        }
    }
    fn hex4(&mut self) -> Result<u32> {
        let mut n = 0u32;
        for _ in 0..4 {
            let digit = match self.bytes.get(self.at) {
                Some(b @ b'0'..=b'9') => b - b'0',
                Some(b @ b'a'..=b'f') => b - b'a' + 10,
                Some(b @ b'A'..=b'F') => b - b'A' + 10,
                Some(_) => {
                    self.at += 1;
                    return self.fail("invalid escape");
                }
                None => return self.fail("EOF while parsing a string"),
            };
            n = n * 16 + digit as u32;
            self.at += 1;
        }
        Ok(n)
    }

    pub fn number(&mut self) -> Result<f64> {
        self.ws();
        let start = self.at;
        let negative = self.bytes.get(self.at) == Some(&b'-');
        self.at += negative as usize;
        let digits = self.at;
        let mut whole: u64 = 0;
        while let Some(b @ b'0'..=b'9') = self.bytes.get(self.at) {
            whole = whole.wrapping_mul(10).wrapping_add((b - b'0') as u64);
            self.at += 1;
        }
        let count = self.at - digits;
        if count == 0 {
            self.at += (self.at < self.bytes.len()) as usize;
            return self.fail(if self.at > self.bytes.len() || start == self.bytes.len() { "EOF while parsing a value" } else { "expected value" });
        }
        if count > 1 && self.bytes[digits] == b'0' {
            self.at = digits + 1;
            return self.fail("invalid number");
        }
        let mut plain = true;
        if self.bytes.get(self.at) == Some(&b'.') {
            plain = false;
            self.at += 1;
            let from = self.at;
            while let Some(b'0'..=b'9') = self.bytes.get(self.at) {
                self.at += 1;
            }
            if self.at == from {
                return self.fail("invalid number");
            }
        }
        if let Some(b'e' | b'E') = self.bytes.get(self.at) {
            plain = false;
            self.at += 1;
            if let Some(b'+' | b'-') = self.bytes.get(self.at) {
                self.at += 1;
            }
            let from = self.at;
            while let Some(b'0'..=b'9') = self.bytes.get(self.at) {
                self.at += 1;
            }
            if self.at == from {
                return self.fail("invalid number");
            }
        }
        // Up to 15 digits and nothing else: every such number is an f64, exactly.
        if plain && count <= 15 {
            return Ok(if negative { -(whole as f64) } else { whole as f64 });
        }
        match self.text[start..self.at].parse::<f64>() {
            Ok(n) if n.is_finite() => Ok(n),
            _ => self.fail("number out of range"),
        }
    }
    /// A whole number of at most 15 digits, as a journal's seq and attempt are.
    pub fn whole(&mut self) -> Result<u64> {
        let n = self.number()?;
        if n >= 0.0 && n.fract() == 0.0 {
            Ok(n as u64)
        } else {
            self.fail("expected a whole number")
        }
    }

    pub fn value(&mut self) -> Result<Value> {
        match self.peek() {
            Some(b'"') => self.string().map(|s| Value::String(s.into_owned())),
            Some(b'{') => {
                self.at += 1;
                self.nest()?;
                let mut map = Map::new();
                if !self.eat(b'}') {
                    loop {
                        if self.peek() != Some(b'"') {
                            self.at += (self.at < self.bytes.len()) as usize;
                            return self.fail(if self.at > self.bytes.len() { "EOF while parsing an object" } else { "key must be a string" });
                        }
                        let key = self.string()?;
                        if !self.eat(b':') {
                            self.at += (self.at < self.bytes.len()) as usize;
                            return self.fail("expected `:`");
                        }
                        let value = self.value()?;
                        map.put(key, value);
                        if self.eat(b',') {
                            continue;
                        }
                        if self.eat(b'}') {
                            break;
                        }
                        self.at += (self.at < self.bytes.len()) as usize;
                        return self.fail("expected `,` or `}`");
                    }
                }
                self.depth -= 1;
                Ok(Value::Object(map))
            }
            Some(b'[') => {
                self.at += 1;
                self.nest()?;
                let mut list = Vec::new();
                if !self.eat(b']') {
                    loop {
                        list.push(self.value()?);
                        if self.eat(b',') {
                            continue;
                        }
                        if self.eat(b']') {
                            break;
                        }
                        self.at += (self.at < self.bytes.len()) as usize;
                        return self.fail("expected `,` or `]`");
                    }
                }
                self.depth -= 1;
                Ok(Value::Array(list))
            }
            Some(b't') if self.eat_all(b"true") => Ok(Value::Bool(true)),
            Some(b'f') if self.eat_all(b"false") => Ok(Value::Bool(false)),
            Some(b'n') if self.eat_all(b"null") => Ok(Value::Null),
            Some(b'-' | b'0'..=b'9') => self.number().map(|n| Value::Number(Number(n))),
            Some(_) => {
                self.at += 1;
                self.fail("expected value")
            }
            None => self.fail("EOF while parsing a value"),
        }
    }
    fn nest(&mut self) -> Result<()> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return self.fail("recursion limit exceeded");
        }
        Ok(())
    }
}

/// A whole text as one value of `T`.
pub fn from_str<T: FromJson>(text: &str) -> Result<T> {
    let mut reader = Reader::new(text);
    let value = reader.value()?;
    reader.end()?;
    T::from_value(value)
}
pub fn from_slice<T: FromJson>(bytes: &[u8]) -> Result<T> {
    from_str(std::str::from_utf8(bytes).map_err(|e| Error(format!("invalid unicode code point at byte {}", e.valid_up_to())))?)
}
pub fn from_value<T: FromJson>(value: Value) -> Result<T> {
    T::from_value(value)
}

// ---------- writing ----------

/// A number as JavaScript writes it: a whole one with no fraction, the rest as `Number.prototype.toString`.
pub fn write_number(n: f64, out: &mut Vec<u8>) {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        // Every entry's seq and `at`: digits, with no float formatting and nothing allocated.
        let mut digits = [0u8; 20];
        let mut at = digits.len();
        let mut rest = n.abs() as u64;
        loop {
            at -= 1;
            digits[at] = b'0' + (rest % 10) as u8;
            rest /= 10;
            if rest == 0 {
                break;
            }
        }
        if n < 0.0 {
            out.push(b'-');
        }
        out.extend_from_slice(&digits[at..]);
    } else {
        out.extend_from_slice(crate::util::js_num(n).as_bytes());
    }
}

/// A text as JSON.stringify writes it. One with nothing to escape (an id, a key, a port) is copied whole.
pub fn write_str(text: &str, out: &mut Vec<u8>) {
    out.push(b'"');
    let bytes = text.as_bytes();
    let mut from = 0;
    for (i, b) in bytes.iter().enumerate() {
        let escape: &[u8] = match b {
            b'"' => b"\\\"",
            b'\\' => b"\\\\",
            b'\n' => b"\\n",
            b'\r' => b"\\r",
            b'\t' => b"\\t",
            0x08 => b"\\b",
            0x0c => b"\\f",
            0..=0x1f => b"",
            _ => continue,
        };
        out.extend_from_slice(&bytes[from..i]);
        if escape.is_empty() {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            out.extend_from_slice(&[b'\\', b'u', b'0', b'0', HEX[(b >> 4) as usize], HEX[(b & 15) as usize]]);
        } else {
            out.extend_from_slice(escape);
        }
        from = i + 1;
    }
    out.extend_from_slice(&bytes[from..]);
    out.push(b'"');
}

pub fn write_value(v: &Value, out: &mut Vec<u8>) {
    match v {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(true) => out.extend_from_slice(b"true"),
        Value::Bool(false) => out.extend_from_slice(b"false"),
        Value::Number(n) => write_number(n.0, out),
        Value::String(s) => write_str(s, out),
        Value::Array(list) => {
            out.push(b'[');
            for (i, item) in list.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_value(item, out);
            }
            out.push(b']');
        }
        Value::Object(map) => write_map(map, out),
    }
}
pub fn write_map(map: &Map, out: &mut Vec<u8>) {
    out.push(b'{');
    for (i, (key, value)) in map.entries.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        write_str(key, out);
        out.push(b':');
        write_value(value, out);
    }
    out.push(b'}');
}

/// An object written a field at a time, for a type that writes itself: `{`, then each `field` or `some`, then `end`.
pub struct Fields<'a> {
    out: &'a mut Vec<u8>,
    any: bool,
}
impl<'a> Fields<'a> {
    pub fn new(out: &'a mut Vec<u8>) -> Fields<'a> {
        out.push(b'{');
        Fields { out, any: false }
    }
    /// An object that already has fields (it was opened, and something written, by the caller).
    pub fn more(out: &'a mut Vec<u8>) -> Fields<'a> {
        Fields { out, any: true }
    }
    /// `name` is written as it is: a field's name has nothing to escape.
    pub fn field<T: ToJson + ?Sized>(&mut self, name: &str, value: &T) -> &mut Self {
        if std::mem::replace(&mut self.any, true) {
            self.out.push(b',');
        }
        self.out.push(b'"');
        self.out.extend_from_slice(name.as_bytes());
        self.out.extend_from_slice(b"\":");
        value.write_json(self.out);
        self
    }
    /// The field when there is a value, nothing when there is none.
    pub fn some<T: ToJson>(&mut self, name: &str, value: &Option<T>) -> &mut Self {
        if let Some(value) = value {
            self.field(name, value);
        }
        self
    }
    /// The field when it is true.
    pub fn flag(&mut self, name: &str, value: bool) -> &mut Self {
        if value {
            self.field(name, &true);
        }
        self
    }
    pub fn end(&mut self) {
        self.out.push(b'}');
    }
}

/// Compact JSON.
pub fn to_string<T: ToJson + ?Sized>(v: &T) -> String {
    let mut out = Vec::with_capacity(128);
    v.write_json(&mut out);
    // Only whole strs and ASCII are ever pushed.
    String::from_utf8(out).expect("utf8")
}
pub fn to_value<T: ToJson + ?Sized>(v: &T) -> Value {
    v.to_value()
}
/// Two spaces a level, as JSON.stringify(v, null, 2) and serde_json's pretty writer.
pub fn to_string_pretty<T: ToJson + ?Sized>(v: &T) -> String {
    fn go(v: &Value, depth: usize, out: &mut Vec<u8>) {
        let pad = |out: &mut Vec<u8>, depth: usize| {
            out.push(b'\n');
            out.extend(std::iter::repeat_n(b' ', depth * 2));
        };
        match v {
            Value::Array(list) if !list.is_empty() => {
                out.push(b'[');
                for (i, item) in list.iter().enumerate() {
                    if i > 0 {
                        out.push(b',');
                    }
                    pad(out, depth + 1);
                    go(item, depth + 1, out);
                }
                pad(out, depth);
                out.push(b']');
            }
            Value::Object(map) if !map.is_empty() => {
                out.push(b'{');
                for (i, (key, value)) in map.iter().enumerate() {
                    if i > 0 {
                        out.push(b',');
                    }
                    pad(out, depth + 1);
                    write_str(key, out);
                    out.extend_from_slice(b": ");
                    go(value, depth + 1, out);
                }
                pad(out, depth);
                out.push(b'}');
            }
            other => write_value(other, out),
        }
    }
    let mut out = Vec::new();
    go(&v.to_value(), 0, &mut out);
    String::from_utf8(out).expect("utf8")
}

// ---------- types that are JSON ----------

/// A type with a JSON form: it writes its text.
pub trait ToJson {
    fn write_json(&self, out: &mut Vec<u8>);
    /// As a value. Unless a type says otherwise, its text read back.
    fn to_value(&self) -> Value {
        let mut out = Vec::with_capacity(128);
        self.write_json(&mut out);
        std::str::from_utf8(&out).ok().and_then(|text| Reader::new(text).value().ok()).unwrap_or_default()
    }
}
/// A type read from a JSON value, which it takes apart.
pub trait FromJson: Sized {
    fn from_value(v: Value) -> Result<Self>;
}

impl ToJson for Value {
    fn to_value(&self) -> Value {
        self.clone()
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        write_value(self, out)
    }
}
impl FromJson for Value {
    fn from_value(v: Value) -> Result<Value> {
        Ok(v)
    }
}
impl ToJson for Map {
    fn to_value(&self) -> Value {
        Value::Object(self.clone())
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        write_map(self, out)
    }
}
impl FromJson for Map {
    fn from_value(v: Value) -> Result<Map> {
        match v {
            Value::Object(map) => Ok(map),
            other => Err(Error::wrong(&other, "a map")),
        }
    }
}
impl ToJson for bool {
    fn to_value(&self) -> Value {
        Value::Bool(*self)
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(if *self { b"true" } else { b"false" })
    }
}
impl FromJson for bool {
    fn from_value(v: Value) -> Result<bool> {
        v.as_bool().ok_or_else(|| Error::wrong(&v, "a boolean"))
    }
}
impl ToJson for str {
    fn to_value(&self) -> Value {
        Value::String(self.to_string())
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        write_str(self, out)
    }
}
impl ToJson for String {
    fn to_value(&self) -> Value {
        Value::String(self.clone())
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        write_str(self, out)
    }
}
impl FromJson for String {
    fn from_value(v: Value) -> Result<String> {
        match v {
            Value::String(s) => Ok(s),
            other => Err(Error::wrong(&other, "a string")),
        }
    }
}
impl ToJson for Cow<'_, str> {
    fn to_value(&self) -> Value {
        Value::String(self.to_string())
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        write_str(self, out)
    }
}
impl<T: ToJson + ?Sized> ToJson for &T {
    fn to_value(&self) -> Value {
        (**self).to_value()
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        (**self).write_json(out)
    }
}
impl<T: ToJson + ?Sized> ToJson for Rc<T> {
    fn to_value(&self) -> Value {
        (**self).to_value()
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        (**self).write_json(out)
    }
}
impl<T: FromJson> FromJson for Rc<T> {
    fn from_value(v: Value) -> Result<Rc<T>> {
        T::from_value(v).map(Rc::new)
    }
}
impl<T: ToJson + ?Sized> ToJson for Box<T> {
    fn to_value(&self) -> Value {
        (**self).to_value()
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        (**self).write_json(out)
    }
}
/// None is null.
impl<T: ToJson> ToJson for Option<T> {
    fn to_value(&self) -> Value {
        self.as_ref().map_or(Value::Null, ToJson::to_value)
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        match self {
            Some(v) => v.write_json(out),
            None => out.extend_from_slice(b"null"),
        }
    }
}
/// Null is None.
impl<T: FromJson> FromJson for Option<T> {
    fn from_value(v: Value) -> Result<Option<T>> {
        match v {
            Value::Null => Ok(None),
            other => T::from_value(other).map(Some),
        }
    }
}
impl<T: ToJson> ToJson for [T] {
    fn to_value(&self) -> Value {
        Value::Array(self.iter().map(ToJson::to_value).collect())
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        out.push(b'[');
        for (i, item) in self.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            item.write_json(out);
        }
        out.push(b']');
    }
}
impl<T: ToJson> ToJson for Vec<T> {
    fn to_value(&self) -> Value {
        self.as_slice().to_value()
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        self.as_slice().write_json(out)
    }
}
impl<T: ToJson, const N: usize> ToJson for [T; N] {
    fn to_value(&self) -> Value {
        self.as_slice().to_value()
    }
    fn write_json(&self, out: &mut Vec<u8>) {
        self.as_slice().write_json(out)
    }
}
impl<T: FromJson> FromJson for Vec<T> {
    fn from_value(v: Value) -> Result<Vec<T>> {
        match v {
            Value::Array(list) => list.into_iter().map(T::from_value).collect(),
            other => Err(Error::wrong(&other, "a sequence")),
        }
    }
}

/// An object's fields, taken one by one by a type that reads itself. A field that isn't there, and one that is
/// null where the type has an Option, are the same; fields nobody takes are left, and ignored.
pub struct Taken(pub Map);
impl Taken {
    pub fn of(v: Value, what: &str) -> Result<Taken> {
        match v {
            Value::Object(map) => Ok(Taken(map)),
            other => Err(Error::wrong(&other, what)),
        }
    }
    fn raw(&mut self, name: &str) -> Option<Value> {
        self.0.get_mut(name).map(Value::take)
    }
    /// A field that must be there.
    pub fn need<T: FromJson>(&mut self, name: &str) -> Result<T> {
        match self.0.contains_key(name) {
            true => T::from_value(self.raw(name).unwrap_or_default()),
            false => Err(Error::missing(name)),
        }
    }
    /// A field that may be missing: the type's default then.
    pub fn or_default<T: FromJson + Default>(&mut self, name: &str) -> Result<T> {
        match self.0.contains_key(name) {
            true => T::from_value(self.raw(name).unwrap_or_default()),
            false => Ok(T::default()),
        }
    }
    /// A field that may be missing or null.
    pub fn maybe<T: FromJson>(&mut self, name: &str) -> Result<Option<T>> {
        match self.raw(name) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => T::from_value(v).map(Some),
        }
    }
    /// A field that may be missing, and whose null is a value: Some(null).
    pub fn any(&mut self, name: &str) -> Option<Value> {
        self.0.contains_key(name).then(|| self.raw(name).unwrap_or_default())
    }
}

// ---------- json! ----------

/// A value written as JSON, with Rust expressions in it: `json!({ "step": id, "next": [a, b], "n": null })`.
/// An expression is anything `ToJson`, taken by reference.
#[macro_export]
macro_rules! json {
    (null) => { $crate::json::Value::Null };
    ([]) => { $crate::json::Value::Array(Vec::new()) };
    ([ $($items:tt)+ ]) => {{
        let mut list: Vec<$crate::json::Value> = Vec::new();
        $crate::json_items!(list () $($items)+);
        $crate::json::Value::Array(list)
    }};
    ({}) => { $crate::json::Value::Object($crate::json::Map::new()) };
    ({ $($fields:tt)+ }) => {{
        let mut map = $crate::json::Map::new();
        $crate::json_fields!(map $($fields)+);
        $crate::json::Value::Object(map)
    }};
    ($value:expr) => { $crate::json::ToJson::to_value(&$value) };
}
/// A list's items: tokens are gathered up to each comma that isn't inside brackets, and each lot is one `json!`.
#[doc(hidden)]
#[macro_export]
macro_rules! json_items {
    ($list:ident ()) => {};
    ($list:ident ($($item:tt)+)) => { $list.push($crate::json!($($item)+)); };
    ($list:ident ($($item:tt)+) , $($rest:tt)*) => {
        $list.push($crate::json!($($item)+));
        $crate::json_items!($list () $($rest)*);
    };
    ($list:ident ($($item:tt)*) $next:tt $($rest:tt)*) => { $crate::json_items!($list ($($item)* $next) $($rest)*); };
}
/// An object's fields: `"key": value` or `(expression): value`, the value gathered up to its comma.
#[doc(hidden)]
#[macro_export]
macro_rules! json_fields {
    ($map:ident) => {};
    ($map:ident $($rest:tt)+) => { $crate::json_key!($map () $($rest)+); };
}
/// A field's key: the tokens up to its colon.
#[doc(hidden)]
#[macro_export]
macro_rules! json_key {
    ($map:ident ($($key:tt)+) : $($rest:tt)+) => { $crate::json_field!($map (($($key)+)) () $($rest)+); };
    ($map:ident ($($key:tt)*) $next:tt $($rest:tt)*) => { $crate::json_key!($map ($($key)* $next) $($rest)*); };
}
#[doc(hidden)]
#[macro_export]
macro_rules! json_field {
    ($map:ident ($key:tt) ($($value:tt)+)) => { $map.insert(($key).into(), $crate::json!($($value)+)); };
    ($map:ident ($key:tt) ($($value:tt)+) , $($rest:tt)*) => {
        $map.insert(($key).into(), $crate::json!($($value)+));
        $crate::json_fields!($map $($rest)*);
    };
    ($map:ident ($key:tt) ($($value:tt)*) $next:tt $($rest:tt)*) => { $crate::json_field!($map ($key) ($($value)* $next) $($rest)*); };
}
pub use crate::json;
