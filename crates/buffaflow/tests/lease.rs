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

    // A process that ends gives everything back.
    drop(a);
    assert_eq!(db.one("SELECT count(*) FROM leases WHERE owner != ?", &[P::T(&b.owner)], |r| r.int(0)).unwrap(), Some(0));
    drop(b);
    assert_eq!(db.one("SELECT count(*) FROM leases", &[], |r| r.int(0)).unwrap(), Some(0));
    let _ = std::fs::remove_dir_all(&dir);
}
