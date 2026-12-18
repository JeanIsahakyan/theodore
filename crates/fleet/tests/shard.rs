//! A cloud container's link (docs/cloud-spaces.md "Shards"): `WsFleet`
//! made `with_shard` says so in every hello, dials with the shard token as
//! its bearer, and sends a refreshed token as `reauth`.

// tungstenite's accept callback returns `Result<Response, ErrorResponse>`.
#![allow(clippy::result_large_err)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use theodore_fleet::{FleetTiming, WsFleet};
use theodore_fleet_protocol::{
    ClientMessage, DeviceInfo, DeviceKey, DeviceKind, DeviceOs, FleetMode, ServerMessage, b64,
    verify_hello,
};
use theodore_ports::fleet::{FleetCommand, FleetConnect, FleetInbound, FleetPort};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

const WAIT: Duration = Duration::from_secs(30);
const NONCE: [u8; 32] = [3; 32];
const SPACE: &str = "rs_0123456789abcdef0123456789abcdef";

fn info() -> DeviceInfo {
    DeviceInfo {
        name: "Theodore Cloud".into(),
        os: DeviceOs::Linux,
        kind: DeviceKind::Cloud,
        app_version: "0.1.0".into(),
        projects: vec![],
        accepts_remote: true,
        max_mode: FleetMode::Run,
        agents: vec![],
        mcp_auto: vec![],
        cloud: None,
    }
}

async fn accept(listener: &TcpListener) -> (WebSocketStream<TcpStream>, Option<String>) {
    let (tcp, _) = timeout(WAIT, listener.accept())
        .await
        .expect("the shard dials")
        .unwrap();
    let mut auth = None;
    let ws = tokio_tungstenite::accept_hdr_async(tcp, |req: &Request, resp: Response| {
        auth = req
            .headers()
            .get("authorization")
            .map(|v| v.to_str().unwrap().to_string());
        Ok(resp)
    })
    .await
    .unwrap();
    (ws, auth)
}

async fn recv(ws: &mut WebSocketStream<TcpStream>) -> ClientMessage {
    loop {
        match timeout(WAIT, ws.next()).await.expect("a frame in time") {
            Some(Ok(Message::Text(t))) => return serde_json::from_str(&t).unwrap(),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            other => panic!("unexpected frame {other:?}"),
        }
    }
}

async fn send(ws: &mut WebSocketStream<TcpStream>, msg: &ServerMessage) {
    ws.send(Message::text(serde_json::to_string(msg).unwrap()))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_shard_link_says_its_space_kind_and_token_and_reauths() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let key = Arc::new(DeviceKey::from_seed(&[5; 32]).unwrap());
    let timing = FleetTiming {
        backoff_min: Duration::from_millis(20),
        backoff_max: Duration::from_millis(100),
        unavailable_backoff_min: Duration::from_millis(40),
        unavailable_backoff_max: Duration::from_millis(200),
        ping_every: Duration::from_secs(30),
        silence: Duration::from_secs(30),
    };
    let mut link = WsFleet::with_timing(timing)
        .with_shard(SPACE)
        .start(FleetConnect {
            cloud_url: url,
            access_token: "tcs1.first.sig".into(),
            device_id: Some("dev_00000000-0000-0000-0000-000000000001".into()),
            key: key.clone(),
            info: info(),
            spaces: vec![],
            tokens: None,
        });

    let (mut ws, auth) = accept(&listener).await;
    assert_eq!(auth.as_deref(), Some("Bearer tcs1.first.sig"));
    send(&mut ws, &ServerMessage::Challenge { nonce: b64(&NONCE) }).await;
    let ClientMessage::Hello {
        device_id,
        public_key,
        signature,
        info,
        shard,
        ..
    } = recv(&mut ws).await
    else {
        panic!("hello first");
    };
    assert_eq!(shard.as_deref(), Some(SPACE));
    assert_eq!(info.kind, DeviceKind::Cloud);
    assert_eq!(
        device_id.as_deref(),
        Some("dev_00000000-0000-0000-0000-000000000001")
    );
    assert_eq!(public_key, key.public_key());
    assert!(verify_hello(&public_key, &NONCE, &signature));
    send(
        &mut ws,
        &ServerMessage::Welcome {
            device_id: "dev_00000000-0000-0000-0000-000000000001".into(),
            generation: 1,
            resume: BTreeMap::new(),
        },
    )
    .await;
    match timeout(WAIT, link.inbound.recv()).await.unwrap() {
        Some(FleetInbound::Connected { generation, .. }) => assert_eq!(generation, 1),
        other => panic!("{other:?}"),
    }

    // A refreshed shard token goes out as reauth, and is the next dial's.
    link.commands
        .send(FleetCommand::Reauth("tcs1.second.sig".into()))
        .unwrap();
    match recv(&mut ws).await {
        ClientMessage::Reauth { access_token } => assert_eq!(access_token, "tcs1.second.sig"),
        other => panic!("{other:?}"),
    }
    drop(ws);
    let (mut ws, auth) = accept(&listener).await;
    assert_eq!(auth.as_deref(), Some("Bearer tcs1.second.sig"));
    send(&mut ws, &ServerMessage::Challenge { nonce: b64(&NONCE) }).await;
    let ClientMessage::Hello { shard, .. } = recv(&mut ws).await else {
        panic!("hello first");
    };
    assert_eq!(
        shard.as_deref(),
        Some(SPACE),
        "every hello, not just the first"
    );
    link.commands.send(FleetCommand::Close).unwrap();
}

#[tokio::test]
async fn a_computers_link_sends_no_shard() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let link = WsFleet::new().start(FleetConnect {
        cloud_url: url,
        access_token: "jwt".into(),
        device_id: None,
        key: Arc::new(DeviceKey::generate().unwrap()),
        info: info(),
        spaces: vec![],
        tokens: None,
    });
    let (mut ws, _) = accept(&listener).await;
    send(&mut ws, &ServerMessage::Challenge { nonce: b64(&NONCE) }).await;
    let ClientMessage::Hello { shard, .. } = recv(&mut ws).await else {
        panic!("hello first");
    };
    assert_eq!(shard, None);
    link.commands.send(FleetCommand::Close).unwrap();
}
