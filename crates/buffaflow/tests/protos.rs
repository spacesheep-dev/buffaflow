//! Node types from protos run as their RPCs: a run of the demo service's types (buffaflow-core/tests/protos) against a
//! stand-in for it over Connect's JSON. The request is the node's data inputs, the answer its outputs, and what
//! proto3's JSON leaves out of an answer (an empty list) is there all the same.
use buffaflow::app::App;
use buffaflow::http::{serve, Reply};
use buffaflow_core::json::{from_slice, from_str, json, Value};
use buffaflow_core::{node_types_from, NodeKind, NodeTypeInfo, PortSpec, StartRequest};
use std::sync::{Arc, Mutex};

const SET: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../buffaflow-core/tests/protos/demo.json");

#[test]
fn a_type_from_protos_runs_as_its_rpc() {
    let asked: Arc<Mutex<Vec<(String, Value)>>> = Default::default();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let log = asked.clone();
    serve(listener, move |req| {
        let body: Value = from_slice(&req.body).unwrap_or(Value::Null);
        log.lock().unwrap().push((req.path.clone(), body.clone()));
        let answer = match req.path.as_str() {
            "/demo.v1.TicketService/OpenTicket" => json!({ "ticket": { "id": "t_1", "title": body["title"].clone() } }),
            // every field at its zero: proto3's JSON leaves them all out
            "/demo.v1.TicketService/ListTickets" => json!({}),
            _ => return Reply::Full { status: 404, headers: vec![], body: br#"{"code":"unimplemented","message":"no such method"}"#.to_vec() },
        };
        Reply::Full { status: 200, headers: vec![("content-type".into(), "application/json".into())], body: buffaflow_core::to_json(&answer).into_bytes() }
    });

    let mut app = App::open(":memory:", None).unwrap();
    let mut types = node_types_from(&from_str(&std::fs::read_to_string(SET).unwrap()).unwrap());
    // the run's start: an event, which no host step runs
    let port = |name: &str, execution| PortSpec { name: name.into(), execution, ..Default::default() };
    types.push(NodeTypeInfo { name: "test.started".into(), kind: NodeKind::Event, outputs: vec![port("then", true), port("title", false)], ..Default::default() });
    app.host.use_protos(&url, types);

    let graph = json!({
        "nodes": [
            { "id": "ev", "type": "test.started" },
            { "id": "list", "type": "demo.v1.TicketService.ListTickets" },
            { "id": "open", "type": "demo.v1.TicketService.OpenTicket", "values": { "priority": "PRIORITY_HIGH", "timeout": "5s" } },
        ],
        "wires": [
            { "from": { "node": "ev", "port": "then" }, "to": { "node": "open", "port": "run" } },
            { "from": { "node": "ev", "port": "title" }, "to": { "node": "open", "port": "title" } },
            { "from": { "node": "list", "port": "tickets" }, "to": { "node": "open", "port": "labels" } },
        ],
    });
    let req = StartRequest { scope: "local".into(), workflow: None, graph, input: Some(json!({ "title": "Printer jam" })), start_key: None, actor: None, trace: None };
    let started = app.start_printing(req, false).unwrap();
    let view = app.settle(&started.run, 10_000.0).unwrap();
    let journal = app.engine.export_journal(&started.run).unwrap();
    assert_eq!(view.index.status, "done", "{journal}");

    let asked = asked.lock().unwrap();
    let paths: Vec<&str> = asked.iter().map(|a| a.0.as_str()).collect();
    assert_eq!(paths, ["/demo.v1.TicketService/ListTickets", "/demo.v1.TicketService/OpenTicket"]);
    // only the type's data inputs go: not "timeout", which the request has no field for
    assert_eq!(asked[1].1, json!({ "title": "Printer jam", "priority": "PRIORITY_HIGH", "labels": [] }));
    assert!(journal.contains(r#""ticket":{"id":"t_1","title":"Printer jam"}"#), "{journal}");
}
