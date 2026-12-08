//! An entry whose keys aren't in the engine's order (written by hand, or by another tool) reads as the same entry.
use buffaflow_core::Entry;

const DATA: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata/golden");

#[test]
fn an_entry_with_its_keys_in_another_order_reads_the_same() {
    let mut read = 0;
    for file in std::fs::read_dir(DATA).unwrap() {
        let path = file.unwrap().path();
        if path.extension().is_none_or(|e| e != "jsonl") {
            continue;
        }
        for (n, usual) in std::fs::read_to_string(&path).unwrap().lines().enumerate().skip(1) {
            // The same keys, last first: the type comes before seq and at, and after its own fields.
            let keys: buffaflow_core::json::Map = buffaflow_core::json::from_str(usual).unwrap();
            let turned = buffaflow_core::json::to_string(&keys.into_iter().rev().collect::<buffaflow_core::json::Map>());
            assert_ne!(turned, usual);
            let (a, b): (Entry, Entry) = match (buffaflow_core::json::from_str(usual), buffaflow_core::json::from_str(&turned)) {
                (Ok(a), Ok(b)) => (a, b),
                (a, b) => panic!("{}:{}: {:?} / {:?}\n  {turned}", path.display(), n + 1, a.err(), b.err()),
            };
            assert_eq!(a.line(), usual, "{}:{}", path.display(), n + 1);
            assert_eq!(b.line(), usual, "{}:{}: read from {turned}", path.display(), n + 1);
            read += 1;
        }
    }
    assert!(read > 300, "{read} entries read both ways");
}
