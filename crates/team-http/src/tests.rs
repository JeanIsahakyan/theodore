use serde_json::json;
use wiremock::matchers::{body_json, header, method, path, query_param};
use wiremock::{Mock, MockServer, ResponseTemplate};

use super::*;

const TOKEN: &str = "at_secret_123";

fn auth(server: &MockServer) -> TeamAuth {
    TeamAuth {
        cloud_url: format!("{}/", server.uri()),
        access_token: TOKEN.into(),
    }
}

fn state_json(rev: u64) -> serde_json::Value {
    json!({
        "team": true, "org_id": "org_1", "rev": rev, "role": "owner",
        "repos": ["github:acme/web"], "assignments": [], "skills": [],
        "config_yaml": null,
        "policy": { "agents": null, "models": null, "modes": null, "max_effort": null,
                    "cloud_hours_per_member": null, "member_overrides": {} }
    })
}

#[tokio::test]
async fn state_sends_the_bearer_and_reads_the_etag() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/team/state"))
        .and(header("authorization", format!("Bearer {TOKEN}").as_str()))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("etag", "\"7\"")
                .set_body_json(state_json(7)),
        )
        .mount(&server)
        .await;
    let got = HttpTeam::new().state(&auth(&server), None).await.unwrap();
    let TeamFetched::State { state, etag } = got else {
        panic!("{got:?}")
    };
    assert_eq!(state.rev, 7);
    assert_eq!(state.role, TeamRole::Owner);
    assert_eq!(etag.as_deref(), Some("\"7\""));
}

#[tokio::test]
async fn state_with_if_none_match_can_be_not_modified() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/team/state"))
        .and(header("if-none-match", "\"7\""))
        .respond_with(ResponseTemplate::new(304))
        .mount(&server)
        .await;
    let got = HttpTeam::new()
        .state(&auth(&server), Some("\"7\""))
        .await
        .unwrap();
    assert_eq!(got, TeamFetched::NotModified);
}

#[tokio::test]
async fn team_false_is_no_team() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/team/state"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"team": false})))
        .mount(&server)
        .await;
    let got = HttpTeam::new().state(&auth(&server), None).await.unwrap();
    assert_eq!(got, TeamFetched::NoTeam);
}

#[tokio::test]
async fn a_plan_refusal_carries_the_upgrade_url() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/team/orgs"))
        .and(body_json(json!({"name": "Acme"})))
        .respond_with(ResponseTemplate::new(402).set_body_json(json!({
            "error": { "code": "plan.limit_reached", "message": "Teams need the Team plan",
                       "limit": "team", "upgrade_url": "https://theodore.cloud/pricing" }
        })))
        .mount(&server)
        .await;
    let err = HttpTeam::new()
        .create_org(&auth(&server), "Acme")
        .await
        .unwrap_err();
    assert_eq!(
        err,
        TeamError::PlanRequired {
            message: "Teams need the Team plan".into(),
            upgrade_url: Some("https://theodore.cloud/pricing".into()),
        }
    );
    assert_eq!(err.code(), "team.plan_required");
    assert!(!format!("{err:?}").contains(TOKEN));
}

#[tokio::test]
async fn cloud_errors_keep_their_code_and_others_are_network() {
    let server = MockServer::start().await;
    Mock::given(method("DELETE"))
        .and(path("/v1/team/members/u_1"))
        .respond_with(ResponseTemplate::new(409).set_body_json(json!({
            "error": { "code": "team.last_owner", "message": "An org needs an owner" }
        })))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/team/members"))
        .respond_with(ResponseTemplate::new(503))
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path("/v1/team/repos"))
        .respond_with(ResponseTemplate::new(404).set_body_string("<html>nope</html>"))
        .mount(&server)
        .await;
    let team = HttpTeam::new();
    let a = auth(&server);
    let err = team.remove_member(&a, "u_1").await.unwrap_err();
    assert_eq!(err.code(), "team.last_owner");
    assert_eq!(err.user_message(), "An org needs an owner");
    assert!(matches!(
        team.members(&a).await.unwrap_err(),
        TeamError::Network(_)
    ));
    assert!(matches!(
        team.set_repos(&a, &[]).await.unwrap_err(),
        TeamError::Network(_)
    ));
}

#[tokio::test]
async fn admin_writes_send_the_contract_bodies() {
    let server = MockServer::start().await;
    Mock::given(method("PUT"))
        .and(path("/v1/team/repos"))
        .and(body_json(json!({"repos": ["github:acme/web"]})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"rev": 3})))
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path("/v1/team/assignments"))
        .and(body_json(
            json!({"pr": "github:acme/web#1", "assignee": null}),
        ))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"assignment": null, "rev": 4})),
        )
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path("/v1/team/skills/lint-rules"))
        .and(body_json(json!({"description": "d", "body": "b"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"rev": 5})))
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path("/v1/team/config"))
        .and(body_json(json!({"yaml": null})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"rev": 6})))
        .mount(&server)
        .await;
    Mock::given(method("PATCH"))
        .and(path("/v1/team/members/u%2F2"))
        .and(body_json(json!({"role": "admin"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "member": {"user_id": "u/2", "email": "b@x", "name": null, "role": "admin", "joined_at": 1}
        })))
        .mount(&server)
        .await;
    let team = HttpTeam::new();
    let a = auth(&server);
    assert_eq!(
        team.set_repos(&a, &["github:acme/web".into()])
            .await
            .unwrap(),
        3
    );
    assert_eq!(
        team.assign(&a, "github:acme/web#1", None).await.unwrap(),
        (None, 4)
    );
    assert_eq!(team.put_skill(&a, "lint-rules", "d", "b").await.unwrap(), 5);
    assert_eq!(team.put_config(&a, None).await.unwrap(), 6);
    let m = team.set_role(&a, "u/2", TeamRole::Admin).await.unwrap();
    assert_eq!(m.role, TeamRole::Admin);
}

#[tokio::test]
async fn audit_reads_pages_and_exports_every_row() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/team/audit"))
        .and(query_param("format", "csv"))
        .and(query_param("user", "u_1"))
        .respond_with(ResponseTemplate::new(200).set_body_string("id,at\n1,2\n"))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/team/audit"))
        .and(query_param("limit", "500"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "events": [{"id": "e1", "at": 5, "kind": "turn", "space_id": "s1",
                        "where": "computer", "tools": {"Edit": 2},
                        "user_id": "u_1", "email": "a@x"}],
            "cursor": "c2"
        })))
        .mount(&server)
        .await;
    let team = HttpTeam::new();
    let a = auth(&server);
    let page = team
        .audit(
            &a,
            &AuditQuery {
                limit: Some(900),
                ..AuditQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(page.cursor.as_deref(), Some("c2"));
    assert_eq!(page.events[0].tools.as_ref().unwrap()["Edit"], 2);
    let csv = team
        .audit_export(
            &a,
            &AuditQuery {
                user: Some("u_1".into()),
                cursor: Some("ignored".into()),
                ..AuditQuery::default()
            },
            AuditFormat::Csv,
        )
        .await
        .unwrap();
    assert_eq!(csv, b"id,at\n1,2\n");
}

#[tokio::test]
async fn policy_check_answers_ok_or_blocked() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/v1/team/policy/check"))
        .and(query_param("agent", "gemini"))
        .and(query_param("where", "cloud"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": false,
            "blocked": {"code": "team.policy_blocked", "rule": "agent",
                        "message": "Acme allows only Claude.", "allowed": ["claude"]}
        })))
        .mount(&server)
        .await;
    let got = HttpTeam::new()
        .policy_check(
            &auth(&server),
            &PolicyCheck {
                agent: "gemini",
                model: None,
                mode: "edit",
                effort: None,
                where_: theodore_domain::team::AuditWhere::Cloud,
            },
        )
        .await
        .unwrap();
    let blocked = got.unwrap_err();
    assert_eq!(blocked.message, "Acme allows only Claude.");
}

#[tokio::test]
async fn no_cloud_url_is_unavailable() {
    let a = TeamAuth {
        cloud_url: "  ".into(),
        access_token: TOKEN.into(),
    };
    assert_eq!(
        HttpTeam::new().members(&a).await.unwrap_err(),
        TeamError::Unavailable
    );
}
