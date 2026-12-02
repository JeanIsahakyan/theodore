//! Composer drafts (docs/fleet.md "Drafts"): the key a space's draft goes
//! under, who it is sealed for, and which records from the hub reach the
//! UI. A child of `fleet_tests`, for its harness.

use theodore_contract::{Ephemeral, FleetDraft, FleetDraftPut};
use theodore_fleet_protocol::draft::DraftContent;
use theodore_fleet_protocol::{
    ClientMessage, DeviceKey, DeviceKind, ServerMessage, SignedEnvelope, open_draft, seal_draft,
};
use theodore_ports::{FleetInbound, Secrets, Store};

use super::{
    ME, ORIGIN, PHONE, STRANGER, TARGET, client, connect, ephemerals, hosted_row, my_key, now,
    summary, trust, wait_until,
};
use crate::testkit::{Fixtures, fixtures};
use crate::usecases::fleet::TrustedDevice;
use crate::usecases::fleet_drafts::{draft_key, draft_recipients, draft_space};
use crate::{Core, Receivers};

fn own_key(f: &Fixtures) -> DeviceKey {
    let secret = f
        .secrets
        .get(theodore_secrets::FLEET_DEVICE_KEY)
        .unwrap()
        .expect("made on connect");
    DeviceKey::from_secret(&secret).unwrap()
}

/// Connected as `ME`; `PHONE` (trusted), `ORIGIN` (Claude via the cloud,
/// trusted), `TARGET` (a computer, trusted) and `STRANGER` (not trusted)
/// listed.
async fn linked(f: &Fixtures) -> (Core, Receivers, DeviceKey, DeviceKey, DeviceKey) {
    let (core, recv) = super::start(f);
    let (phone, mcp, mac, stranger) = (
        DeviceKey::generate().unwrap(),
        DeviceKey::generate().unwrap(),
        DeviceKey::generate().unwrap(),
        DeviceKey::generate().unwrap(),
    );
    connect(
        f,
        &core,
        false,
        vec![
            client(PHONE, &phone, "iPhone", DeviceKind::Mobile),
            client(ORIGIN, &mcp, "Claude (MCP)", DeviceKind::Mcp),
            summary(TARGET, &mac, "mac1", vec![]),
            summary(STRANGER, &stranger, "who", vec![]),
        ],
    )
    .await;
    for d in [PHONE, ORIGIN, TARGET] {
        trust(&core, d).await;
    }
    (core, recv, phone, mcp, mac)
}

fn puts(f: &Fixtures) -> Vec<SignedEnvelope> {
    f.fleet
        .sent()
        .into_iter()
        .filter_map(|m| match m {
            ClientMessage::DraftPut { envelope } => Some(envelope),
            _ => None,
        })
        .collect()
}

fn put(space: &str, text: Option<&str>, at: u64) -> FleetDraftPut {
    FleetDraftPut {
        space: space.into(),
        text: text.map(str::to_string),
        updated_ms: at,
    }
}

/// A record written by `writer` (key `key`), sealed for `to`.
fn record(
    key: &DeviceKey,
    writer: &str,
    space: &str,
    at: u64,
    text: Option<&str>,
    to: &[(String, String)],
) -> SignedEnvelope {
    let content = text.map(|t| DraftContent { text: t.into() });
    seal_draft(key, space, writer, at, content.as_ref(), to).unwrap()
}

fn deliver_drafts(f: &Fixtures, list: Vec<SignedEnvelope>) {
    f.fleet
        .push(FleetInbound::Message(ServerMessage::Drafts { list }));
}

fn drafts(recv: &mut Receivers) -> Vec<FleetDraft> {
    ephemerals(recv)
        .into_iter()
        .filter_map(|e| match e {
            Ephemeral::FleetDraft { draft } => Some(draft),
            _ => None,
        })
        .collect()
}

fn pin(id: &str, kind: Option<&str>) -> TrustedDevice {
    TrustedDevice {
        device_id: id.into(),
        public_key: format!("pk-{id}"),
        name: id.into(),
        kind: kind.map(str::to_string),
        auto: Default::default(),
        auto_until_ms: None,
    }
}

#[test]
fn a_space_maps_to_its_key_and_back() {
    let hosted = vec![("rs_h".to_string(), "loc_h".to_string())];
    // A mirrored space: its fleet id.
    assert_eq!(draft_key(ME, "rs_m", &hosted).as_deref(), Some("rs_m"));
    // A local space hosted here for the fleet: its fleet id.
    assert_eq!(draft_key(ME, "loc_h", &hosted).as_deref(), Some("rs_h"));
    // Any other local space: <me>/<id>.
    let local = format!("{ME}/loc1");
    assert_eq!(draft_key(ME, "loc1", &hosted), Some(local.clone()));
    assert_eq!(draft_key(ME, "", &hosted), None);
    assert_eq!(draft_key(ME, "a/b", &hosted), None);
    assert_eq!(draft_key(ME, "sp ace", &hosted), None);

    assert_eq!(draft_space(ME, "rs_h", &hosted).as_deref(), Some("loc_h"));
    assert_eq!(draft_space(ME, "rs_m", &hosted).as_deref(), Some("rs_m"));
    assert_eq!(draft_space(ME, &local, &hosted).as_deref(), Some("loc1"));
    // Another device's local space, or anything else: dropped.
    assert_eq!(draft_space(ME, &format!("{PHONE}/loc1"), &hosted), None);
    assert_eq!(draft_space(ME, &format!("{ME}/a/b"), &hosted), None);
    assert_eq!(draft_space(ME, &format!("{ME}x/loc1"), &hosted), None);
    assert_eq!(draft_space(ME, "loc1", &hosted), None);
}

#[test]
fn a_draft_is_sealed_for_me_and_every_pin_but_mcp() {
    let pins = vec![
        pin(PHONE, Some("mobile")),
        pin(ORIGIN, Some("mcp")),
        // Pinned before kinds were kept: the cloud's listing says mcp.
        pin(STRANGER, None),
        pin(TARGET, None),
        pin(ME, None),
    ];
    let listed = |id: &str| (id == STRANGER).then_some(DeviceKind::Mcp);
    let ids: Vec<String> = draft_recipients(ME, "pk-me", &pins, listed)
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    assert_eq!(ids, [ME, PHONE, TARGET]);
}

#[tokio::test]
async fn a_put_goes_sealed_for_this_device_and_its_pins_only_while_connected() {
    let f = fixtures();
    let (core, _recv, phone, mcp, mac) = linked(&f).await;
    let at = now(&f);
    assert!(
        core.fleet_draft_put(put("loc1", Some("hello"), at))
            .await
            .unwrap()
    );
    wait_until("the put", || puts(&f).len() == 1).await;
    let env = puts(&f).remove(0);
    let me = own_key(&f);
    let (body, content) = open_draft(&env, &my_key(&f), ME, me.seed()).unwrap();
    assert_eq!(body.space, format!("{ME}/loc1"));
    assert_eq!((body.device_id.as_str(), body.updated_ms), (ME, at));
    assert_eq!(content.unwrap().text, "hello");
    // The phone and the trusted computer read it; Claude via the cloud doesn't.
    let readers: Vec<&str> = body
        .sealed
        .as_ref()
        .unwrap()
        .keys
        .iter()
        .map(|k| k.device_id.as_str())
        .collect();
    assert_eq!(readers, [ME, PHONE, TARGET]);
    assert!(open_draft(&env, &my_key(&f), PHONE, phone.seed()).is_ok());
    assert!(open_draft(&env, &my_key(&f), TARGET, mac.seed()).is_ok());
    assert!(open_draft(&env, &my_key(&f), ORIGIN, mcp.seed()).is_err());

    // Emptied: a clearing.
    assert!(
        core.fleet_draft_put(put("loc1", Some(""), at + 1))
            .await
            .unwrap()
    );
    wait_until("the clearing", || puts(&f).len() == 2).await;
    let (body, content) = open_draft(&puts(&f)[1], &my_key(&f), ME, me.seed()).unwrap();
    assert!(body.sealed.is_none() && content.is_none());

    // Over 16 KB: stays here.
    let big = "x".repeat(16 * 1024 + 1);
    assert!(
        !core
            .fleet_draft_put(put("loc1", Some(&big), at + 2))
            .await
            .unwrap()
    );
    // Disconnected: not sent, the UI tries again.
    f.fleet.push(FleetInbound::Disconnected {
        reason: "gone".into(),
        retry_in_ms: 1000,
    });
    wait_until("disconnected", || !core.fleet_tools_available()).await;
    assert!(
        !core
            .fleet_draft_put(put("loc1", Some("later"), at + 3))
            .await
            .unwrap()
    );
    assert_eq!(puts(&f).len(), 2);
}

#[tokio::test]
async fn a_hosted_space_puts_under_its_fleet_id() {
    let f = fixtures();
    f.store
        .fleet_hosted_put(&hosted_row("rs_h", "loc_h", 1))
        .unwrap();
    let (core, _recv, ..) = linked(&f).await;
    assert!(
        core.fleet_draft_put(put("loc_h", Some("hi"), now(&f)))
            .await
            .unwrap()
    );
    wait_until("the put", || puts(&f).len() == 1).await;
    let body: theodore_fleet_protocol::DraftBody = puts(&f)[0].peek_as().unwrap();
    assert_eq!(body.space, "rs_h");
}

#[tokio::test]
async fn the_welcome_asks_for_drafts_since_the_newest_taken() {
    let f = fixtures();
    let (core, mut recv, phone, ..) = linked(&f).await;
    let syncs = |f: &Fixtures| -> Vec<u64> {
        f.fleet
            .sent()
            .into_iter()
            .filter_map(|m| match m {
                ClientMessage::DraftsSync { since_ms } => Some(since_ms),
                _ => None,
            })
            .collect()
    };
    wait_until("the sync", || syncs(&f) == [0]).await;
    let to = [
        (ME.to_string(), my_key(&f)),
        (PHONE.to_string(), phone.public_key()),
    ];
    let at = now(&f);
    deliver_drafts(
        &f,
        vec![record(
            &phone,
            PHONE,
            "rs_m",
            at,
            Some("from the phone"),
            &to,
        )],
    );
    wait_until("the draft", || !drafts(&mut recv).is_empty()).await;
    wait_until("the cursor", || {
        f.store
            .kv_get("fleet.drafts_since:org_a")
            .unwrap()
            .and_then(|v| v.as_u64())
            == Some(at)
    })
    .await;
    // The next welcome.
    f.fleet.push(FleetInbound::Connected {
        device_id: ME.into(),
        generation: super::GENERATION + 1,
        resume: Default::default(),
    });
    wait_until("the second sync", || syncs(&f) == [0, at - 1]).await;
    drop(core);
}

#[tokio::test]
async fn only_records_from_this_device_or_a_non_mcp_pin_sealed_for_it_reach_the_ui() {
    let f = fixtures();
    f.store
        .fleet_hosted_put(&hosted_row("rs_h", "loc_h", 1))
        .unwrap();
    let (core, mut recv, phone, mcp, _) = linked(&f).await;
    let me = own_key(&f);
    let stranger = DeviceKey::generate().unwrap();
    let mine = (ME.to_string(), my_key(&f));
    let at = now(&f);
    deliver_drafts(
        &f,
        vec![
            // Kept: the phone's, on a mirrored space.
            record(
                &phone,
                PHONE,
                "rs_m",
                at,
                Some("phone"),
                &[mine.clone(), (PHONE.into(), phone.public_key())],
            ),
            // Kept: the phone's on a space hosted here ─▶ its local id.
            record(&phone, PHONE, "rs_h", at, None, std::slice::from_ref(&mine)),
            // Kept: this device's own, on a local space.
            record(
                &me,
                ME,
                &format!("{ME}/loc1"),
                at,
                Some("mine"),
                std::slice::from_ref(&mine),
            ),
            // Dropped: not pinned here.
            record(
                &stranger,
                STRANGER,
                "rs_m",
                at + 1,
                Some("x"),
                std::slice::from_ref(&mine),
            ),
            // Dropped: Claude via the cloud (its key is the cloud's).
            record(
                &mcp,
                ORIGIN,
                "rs_m",
                at + 1,
                Some("x"),
                std::slice::from_ref(&mine),
            ),
            // Dropped: not sealed for this device.
            record(
                &phone,
                PHONE,
                "rs_m",
                at + 1,
                Some("x"),
                &[(PHONE.into(), phone.public_key())],
            ),
            // Dropped: another device's local space.
            record(
                &phone,
                PHONE,
                &format!("{PHONE}/loc9"),
                at + 1,
                Some("x"),
                std::slice::from_ref(&mine),
            ),
            // Dropped: signed by the phone, claimed as this device's.
            {
                let mut e = record(&phone, PHONE, "rs_m", at + 1, Some("x"), &[mine]);
                e.device_id = ME.into();
                e
            },
        ],
    );
    let mut got = Vec::new();
    wait_until("the drafts", || {
        got.extend(drafts(&mut recv));
        got.len() >= 3
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    got.extend(drafts(&mut recv));
    let seen: Vec<(String, Option<String>, String)> = got
        .into_iter()
        .map(|d| (d.space, d.text, d.device_name))
        .collect();
    assert_eq!(
        seen,
        [
            ("rs_m".into(), Some("phone".into()), "iPhone".into()),
            ("loc_h".into(), None, "iPhone".into()),
            (
                "loc1".into(),
                Some("mine".into()),
                crate::usecases::fleet_drafts::OWN_NAME.into()
            ),
        ]
    );
    drop(core);
}
