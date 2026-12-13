//! Where a host's key is kept between runs of the app: the macOS Keychain (docs/hosts.md, section 2), one entry per
//! host, its account the host's origin. Never on disk. Tests keep theirs in memory.
#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::sync::Mutex;

/// The Keychain service the app's keys are under.
pub const SERVICE: &str = "dev.buffaflow.desktop";

pub trait Keys: Send + Sync {
    /// The key kept for a host's origin ("https://spacesheep.dev"), if any.
    fn get(&self, origin: &str) -> Option<String>;
    fn set(&self, origin: &str, key: &str) -> Result<(), String>;
    /// Forget it: the host no longer takes it.
    fn delete(&self, origin: &str);
}

/// The login Keychain, under `service`.
pub struct Keychain {
    pub service: String,
}

#[cfg(target_os = "macos")]
impl Keys for Keychain {
    fn get(&self, origin: &str) -> Option<String> {
        let bytes = security_framework::passwords::get_generic_password(&self.service, origin).ok()?;
        String::from_utf8(bytes).ok().filter(|k| !k.is_empty())
    }
    fn set(&self, origin: &str, key: &str) -> Result<(), String> {
        security_framework::passwords::set_generic_password(&self.service, origin, key.as_bytes()).map_err(|e| format!("the Keychain didn't keep the key: {e}"))
    }
    fn delete(&self, origin: &str) {
        let _ = security_framework::passwords::delete_generic_password(&self.service, origin);
    }
}

/// No Keychain here: a key lasts as long as the app.
#[cfg(not(target_os = "macos"))]
impl Keys for Keychain {
    fn get(&self, _: &str) -> Option<String> {
        None
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn delete(&self, _: &str) {}
}

/// Keys in memory, for tests.
#[cfg(test)]
#[derive(Default)]
pub struct Memory(pub Mutex<HashMap<String, String>>);

#[cfg(test)]
impl Keys for Memory {
    fn get(&self, origin: &str) -> Option<String> {
        self.0.lock().unwrap().get(origin).cloned()
    }
    fn set(&self, origin: &str, key: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(origin.into(), key.into());
        Ok(())
    }
    fn delete(&self, origin: &str) {
        self.0.lock().unwrap().remove(origin);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_keeps_one_key_per_origin() {
        let keys = Memory::default();
        assert_eq!(keys.get("https://a.dev"), None);
        keys.set("https://a.dev", "ss_1").unwrap();
        keys.set("https://b.dev", "ss_2").unwrap();
        keys.set("https://a.dev", "ss_3").unwrap();
        assert_eq!((keys.get("https://a.dev").as_deref(), keys.get("https://b.dev").as_deref()), (Some("ss_3"), Some("ss_2")));
        keys.delete("https://a.dev");
        assert_eq!(keys.get("https://a.dev"), None);
    }

    /// The real Keychain, under a test service, its entry deleted after: `cargo test keychain -- --ignored`.
    #[test]
    #[ignore]
    #[cfg(target_os = "macos")]
    fn keychain_keeps_and_forgets_a_key() {
        let keys = Keychain { service: format!("{SERVICE}.test") };
        let origin = "https://keychain-test.invalid";
        keys.delete(origin);
        assert_eq!(keys.get(origin), None);
        keys.set(origin, "ss_test_1").unwrap();
        keys.set(origin, "ss_test_2").unwrap();
        assert_eq!(keys.get(origin).as_deref(), Some("ss_test_2"));
        keys.delete(origin);
        assert_eq!(keys.get(origin), None);
    }
}
