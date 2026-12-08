//! One process drives a run at a time: two connections to one runs file stand in for two processes.
use buffaflow::sqlite::{open, Leases, P};

#[test]
fn one_holder_at_a_time() {
    let dir = std::env::temp_dir().join(format!("buffaflow-lease-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("runs.sqlite");
    let path = path.to_str().unwrap();
    let (a, b) = (Leases::new(open(path).unwrap()), Leases::new(open(path).unwrap()));
    assert_ne!(a.owner, b.owner);

    assert_eq!(a.take("run_1").unwrap(), Ok(()));
    assert_eq!(a.take("run_1").unwrap(), Ok(()), "its own, again");
    assert_eq!(b.take("run_1").unwrap(), Err(a.owner.clone()), "refused, with who has it");
    assert_eq!(b.take("run_2").unwrap(), Ok(()), "another run is free");
    assert!(a.holds("run_1") && !b.holds("run_1"));

    a.give_back("run_1");
    assert_eq!(b.take("run_1").unwrap(), Ok(()), "given back: free at once");
    assert_eq!(a.take("run_1").unwrap(), Err(b.owner.clone()));

    // The holder died: its lease is free once it has run out, and the dead holder can't renew it afterwards.
    let db = open(path).unwrap();
    db.change("UPDATE leases SET expires = 1 WHERE name = ?", &[P::T("drive:run_1")]).unwrap();
    assert_eq!(a.take("run_1").unwrap(), Ok(()));
    db.change("UPDATE leases SET expires = 1 WHERE name = ?", &[P::T("drive:run_2")]).unwrap();
    assert_eq!(a.take("run_2").unwrap(), Ok(()));
    let owner: Option<String> = db.one("SELECT owner FROM leases WHERE name = ?", &[P::T("drive:run_2")], |r| r.text(0).to_string()).unwrap();
    assert_eq!(owner, Some(a.owner.clone()));

    // Held for a while: past a third of the lease it is renewed in the file, and once it has run out unrenewed
    // (the process stood still) it is taken afresh, or lost to whoever took it meanwhile.
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as f64;
    let expires = |run: &str| db.one("SELECT expires FROM leases WHERE name = ?", &[P::T(&format!("drive:{run}"))], |r| r.float(0)).unwrap().unwrap();
    assert_eq!(a.take_at("run_1", now + 4_000.0).unwrap(), Ok(()));
    assert_eq!(expires("run_1"), now + 14_000.0, "renewed");
    assert_eq!(b.take_at("run_1", now + 13_000.0).unwrap(), Err(a.owner.clone()), "still a's");
    assert_eq!(a.take_at("run_1", now + 30_000.0).unwrap(), Ok(()), "ran out with nobody else there: taken again");
    assert_eq!(b.take_at("run_1", now + 60_000.0).unwrap(), Ok(()), "ran out: b's now");
    assert_eq!(a.take_at("run_1", now + 61_000.0).unwrap(), Err(b.owner.clone()), "a finds it lost");
    assert!(!a.holds("run_1"));
    b.give_back("run_1");

    drop(a);
    assert_eq!(db.one("SELECT count(*) FROM leases WHERE owner != ?", &[P::T(&b.owner)], |r| r.int(0)).unwrap(), Some(0));
    drop(b);
    assert_eq!(db.one("SELECT count(*) FROM leases", &[], |r| r.int(0)).unwrap(), Some(0));
    let _ = std::fs::remove_dir_all(&dir);
}
