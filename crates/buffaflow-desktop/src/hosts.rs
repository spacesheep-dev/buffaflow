//! The hosts a person has added in the app, kept between launches: a host on the web (Spacesheep), one on this machine
//! (`buffaflow dev`), or a project folder's runs.sqlite. Each is just the address as typed, cleaned up; how to reach it
//! (a connect code, or straight in) is the host's to say, in its /.well-known/buffaflow, each time it opens. The list
//! lives in hosts.json in the app's support folder; keys never do (the Keychain has them, keys.rs).
use buffaflow_core::json::{json, Value};
use buffaflow_core::{parse_js, to_json};
use std::path::{Path, PathBuf};

/// How a host was reached when it last opened: shown beside its name. Never trusted: each opening asks the host again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Via {
    /// Not opened yet.
    New,
    /// The host signs people in: a connect code, then the key in the Keychain.
    Code,
    /// No sign-in: straight in (`buffaflow dev` on this machine).
    Direct,
    /// A runs file in a folder on this Mac.
    Folder,
}

impl Via {
    pub fn word(self) -> &'static str {
        match self {
            Via::New => "new",
            Via::Code => "code",
            Via::Direct => "direct",
            Via::Folder => "folder",
        }
    }
    fn from_word(w: &str) -> Via {
        match w {
            "code" => Via::Code,
            "direct" => Via::Direct,
            "folder" => Via::Folder,
            _ => Via::New,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Host {
    /// As cleaned up from what was typed: "https://spacesheep.dev/flow", "http://localhost:8000", "/Users/j/proj".
    pub address: String,
    /// The host's own name once it has opened ("Spacesheep", "This Mac"), else the address without its scheme.
    pub name: String,
    pub via: Via,
}

impl Host {
    /// A folder is named for itself ("graph-engine-demo"), a URL for its address until the host names itself.
    pub fn new(address: String) -> Host {
        if is_folder(&address) {
            let name = address.rsplit('/').find(|p| !p.is_empty()).unwrap_or("/").to_string();
            return Host { name, address, via: Via::Folder };
        }
        Host { name: short(&address), address, via: Via::New }
    }
    pub fn is_folder(&self) -> bool {
        is_folder(&self.address)
    }
}

fn is_folder(address: &str) -> bool {
    address.starts_with('/')
}

/// The address without its scheme or a folder's home: "spacesheep.dev/flow", "localhost:8000", "~/proj".
pub fn short(address: &str) -> String {
    if is_folder(address) {
        let home = std::env::var("HOME").unwrap_or_default();
        return match address.strip_prefix(&home) {
            Some(rest) if !home.is_empty() => format!("~{rest}"),
            _ => address.to_string(),
        };
    }
    address.split_once("://").map_or(address, |(_, rest)| rest).to_string()
}

/// What was typed, as an address to keep: a folder (`/…` or `~/…`), else a URL. No scheme: http for this machine
/// (localhost, 127.0.0.1, [::1]), https for anything else. The query, fragment and a trailing slash go. A URL must be
/// https, or http to this machine (a key never goes out in the clear).
pub fn address(typed: &str) -> Result<String, String> {
    let t = typed.trim();
    if t.is_empty() {
        return Err("type a host's address, or a folder".into());
    }
    if t == "~" || t.starts_with("~/") || t.starts_with('/') {
        let home = std::env::var("HOME").unwrap_or_default();
        let path = if t == "~" {
            home
        } else if let Some(rest) = t.strip_prefix("~/") {
            format!("{home}/{rest}")
        } else {
            t.to_string()
        };
        let path = path.trim_end_matches('/');
        return Ok(if path.is_empty() { "/".into() } else { path.to_string() });
    }
    let url = if t.contains("://") {
        t.to_string()
    } else {
        let name = t.split(['/', ':', '?', '#']).next().unwrap_or("").to_ascii_lowercase();
        let local = matches!(name.as_str(), "localhost" | "127.0.0.1") || t.starts_with("[::1]");
        format!("{}://{t}", if local { "http" } else { "https" })
    };
    let url = url.split(['?', '#']).next().unwrap_or("").trim_end_matches('/').to_string();
    crate::remote::allowed(&url)?;
    let origin = crate::remote::origin(&url)?;
    // The scheme and host lower-cased, the path as typed.
    Ok(format!("{origin}{}", &url[origin.len()..]))
}

/// The places a host's /.well-known/buffaflow may be, in order: under the address's path when it has one
/// ("https://spacesheep.dev/flow/.well-known/buffaflow"), then at the site's root.
pub fn well_knowns(address: &str) -> Result<Vec<String>, String> {
    let origin = crate::remote::origin(address)?;
    let path = address[origin.len().min(address.len())..].trim_end_matches('/');
    let root = format!("{origin}/.well-known/buffaflow");
    Ok(if path.is_empty() || !path.starts_with('/') { vec![root] } else { vec![format!("{origin}{path}/.well-known/buffaflow"), root] })
}

/// The list, and where it's kept: none for tests and stills, so nothing is written.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Hosts {
    pub hosts: Vec<Host>,
    /// The one open last, by address: it opens first next time.
    pub last: Option<String>,
    pub file: Option<PathBuf>,
}

impl Hosts {
    /// ~/Library/Application Support/Buffaflow/hosts.json (BFDESK_HOSTS: another file).
    pub fn default_file() -> Option<PathBuf> {
        if let Some(f) = std::env::var_os("BFDESK_HOSTS").filter(|f| !f.is_empty()) {
            return Some(f.into());
        }
        let home = std::env::var_os("HOME")?;
        Some(Path::new(&home).join("Library/Application Support/Buffaflow/hosts.json"))
    }

    /// The list from `file`: none yet (or unreadable) is an empty list, which the window offers to fill.
    pub fn load(file: Option<PathBuf>) -> Hosts {
        let doc = file.as_ref().and_then(|f| std::fs::read_to_string(f).ok()).and_then(|t| parse_js(&t).ok());
        let mut me = Hosts { file, ..Default::default() };
        let Some(doc) = doc else { return me };
        for h in doc.get("hosts").and_then(Value::as_array).into_iter().flatten() {
            let Some(address) = h.get("address").and_then(Value::as_str).filter(|a| !a.is_empty()) else { continue };
            if me.find(address).is_some() {
                continue;
            }
            let mut host = Host::new(address.to_string());
            if let Some(name) = h.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()) {
                host.name = name.to_string();
            }
            if !host.is_folder() {
                host.via = Via::from_word(h.get("via").and_then(Value::as_str).unwrap_or(""));
            }
            me.hosts.push(host);
        }
        me.last = doc.get("last").and_then(Value::as_str).filter(|l| me.find(l).is_some()).map(String::from);
        me
    }

    /// Write it, whole, through a temp file: a crash leaves the old list, never half of one.
    pub fn save(&self) -> Result<(), String> {
        let Some(file) = &self.file else { return Ok(()) };
        let hosts: Vec<Value> = self.hosts.iter().map(|h| json!({ "address": h.address.as_str(), "name": h.name.as_str(), "via": h.via.word() })).collect();
        let mut doc = json!({ "hosts": Value::Array(hosts) });
        if let (Some(last), Value::Object(m)) = (&self.last, &mut doc) {
            m.insert("last".into(), Value::String(last.clone()));
        }
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let tmp = file.with_extension("json.tmp");
        std::fs::write(&tmp, to_json(&doc) + "\n").map_err(|e| format!("{}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, file).map_err(|e| format!("{}: {e}", file.display()))
    }

    pub fn find(&self, address: &str) -> Option<usize> {
        self.hosts.iter().position(|h| h.address == address)
    }

    /// Add what was typed (or find it, if it's there already): its place in the list.
    pub fn add(&mut self, typed: &str) -> Result<usize, String> {
        let address = address(typed)?;
        if let Some(i) = self.find(&address) {
            return Ok(i);
        }
        self.hosts.push(Host::new(address));
        Ok(self.hosts.len() - 1)
    }

    /// Take one off the list. Its key's origin when no other host on the list shares it, so the caller can forget
    /// the key too.
    pub fn remove(&mut self, i: usize) -> Option<String> {
        if i >= self.hosts.len() {
            return None;
        }
        let gone = self.hosts.remove(i);
        if self.last.as_ref() == Some(&gone.address) {
            self.last = None;
        }
        if gone.is_folder() {
            return None;
        }
        let origin = crate::remote::origin(&gone.address).ok()?;
        let shared = self.hosts.iter().any(|h| !h.is_folder() && crate::remote::origin(&h.address).ok().as_ref() == Some(&origin));
        (!shared).then_some(origin)
    }

    /// The host opened: its name and how it was reached, as it says now.
    /// Two hosts with one name ("This Mac" on two ports) keep their address beside it.
    pub fn opened(&mut self, i: usize, name: &str, via: Via) {
        let taken = self.hosts.iter().enumerate().any(|(j, h)| j != i && h.name == name);
        let Some(h) = self.hosts.get_mut(i) else { return };
        if !name.is_empty() && !h.is_folder() {
            h.name = if taken { format!("{name} · {}", short(&h.address)) } else { name.to_string() };
        }
        h.via = via;
        self.last = Some(h.address.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_from_what_was_typed() {
        let home = std::env::var("HOME").unwrap();
        for (typed, want) in [
            ("https://spacesheep.dev/flow", "https://spacesheep.dev/flow"),
            ("spacesheep.dev/flow", "https://spacesheep.dev/flow"),
            ("  SpaceSheep.dev/Flow/ ", "https://spacesheep.dev/Flow"),
            ("spacesheep.dev", "https://spacesheep.dev"),
            ("https://spacesheep.dev/?x=1#y", "https://spacesheep.dev"),
            ("localhost:8000/flow", "http://localhost:8000/flow"),
            ("127.0.0.1:7420", "http://127.0.0.1:7420"),
            ("[::1]:7420", "http://[::1]:7420"),
            ("http://localhost:8000/flow/", "http://localhost:8000/flow"),
            ("/Users/j/proj/", "/Users/j/proj"),
        ] {
            assert_eq!(address(typed).as_deref(), Ok(want), "{typed}");
        }
        assert_eq!(address("~/proj").unwrap(), format!("{home}/proj"));
        // In the clear to another machine, nothing, a user in the URL.
        for no in ["http://spacesheep.dev", "http://192.168.1.4:7420", "", "  ", "https://user:pw@a.dev", "ftp://a.dev"] {
            assert!(address(no).is_err(), "{no}");
        }
    }

    #[test]
    fn the_well_known_under_the_path_then_at_the_root() {
        assert_eq!(well_knowns("https://spacesheep.dev/flow").unwrap(), ["https://spacesheep.dev/flow/.well-known/buffaflow", "https://spacesheep.dev/.well-known/buffaflow"]);
        assert_eq!(well_knowns("http://localhost:8000").unwrap(), ["http://localhost:8000/.well-known/buffaflow"]);
    }

    #[test]
    fn a_list_kept_between_launches() {
        let file = std::env::temp_dir().join(format!("bfdesk-hosts-{}-{}", std::process::id(), crate::engine::signal_id())).join("hosts.json");
        let mut hosts = Hosts::load(Some(file.clone()));
        assert!(hosts.hosts.is_empty());
        let ss = hosts.add("spacesheep.dev/flow").unwrap();
        let dev = hosts.add("localhost:8000").unwrap();
        assert_eq!(hosts.add("https://spacesheep.dev/flow/").unwrap(), ss, "the same host twice is one");
        hosts.add("/tmp/proj").unwrap();
        hosts.opened(ss, "Spacesheep", Via::Code);
        hosts.opened(dev, "This Mac", Via::Direct);
        hosts.save().unwrap();
        let back = Hosts::load(Some(file.clone()));
        assert_eq!(back.hosts, hosts.hosts);
        assert_eq!(back.last.as_deref(), Some("http://localhost:8000"));
        assert_eq!(back.hosts.iter().map(|h| (h.name.as_str(), h.via)).collect::<Vec<_>>(), [("Spacesheep", Via::Code), ("This Mac", Via::Direct), ("proj", Via::Folder)]);
        // A second host with the same name keeps its address beside it.
        let other = hosts.add("localhost:9000").unwrap();
        hosts.opened(other, "This Mac", Via::Direct);
        assert_eq!(hosts.hosts[other].name, "This Mac · localhost:9000");
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[test]
    fn removing_a_host_forgets_its_key_unless_another_shares_it() {
        let mut hosts = Hosts::default();
        hosts.add("spacesheep.dev/flow").unwrap();
        hosts.add("spacesheep.dev").unwrap();
        hosts.add("localhost:8000").unwrap();
        hosts.opened(0, "Spacesheep", Via::Code);
        assert_eq!(hosts.remove(0), None, "spacesheep.dev is still on the list");
        assert_eq!(hosts.last, None);
        assert_eq!(hosts.remove(0).as_deref(), Some("https://spacesheep.dev"));
        assert_eq!(hosts.remove(5), None);
        assert_eq!(hosts.hosts.len(), 1);
    }

    #[test]
    fn a_broken_file_is_an_empty_list() {
        let dir = std::env::temp_dir().join(format!("bfdesk-hosts-bad-{}-{}", std::process::id(), crate::engine::signal_id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("hosts.json"), "{ not json").unwrap();
        assert!(Hosts::load(Some(dir.join("hosts.json"))).hosts.is_empty());
        std::fs::write(dir.join("hosts.json"), r#"{"hosts":[{"address":"https://a.dev","via":"code"},{"name":"no address"}],"last":"https://gone.dev"}"#).unwrap();
        let h = Hosts::load(Some(dir.join("hosts.json")));
        assert_eq!((h.hosts.len(), h.hosts[0].name.as_str(), h.hosts[0].via, h.last), (1, "a.dev", Via::Code, None));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
