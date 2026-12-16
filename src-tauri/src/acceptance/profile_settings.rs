//! Check what the restarted DSH actually exposes to the authenticated WebUI.
//! Never include the cookie or the settings response in CI diagnostics.
pub(super) async fn verify(port: u16, cookie: &str) {
    let reply = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
        .post(format!("http://127.0.0.1:{port}/api/settings/describe"))
        .header(reqwest::header::COOKIE, cookie)
        .json(&serde_json::json!({
            "type": "client-request",
            "rpcId": "phl-matrix",
            "method": "settings/describe",
            "payload": {"args": {}}
        }))
        .send()
        .await
        .expect("settings/describe");
    assert_eq!(reply.status(), 200, "previous WebUI session after restart");
    let result: serde_json::Value = reply.json().await.unwrap();
    let sections = result
        .pointer("/result/value/namespaces")
        .and_then(|v| v.as_array())
        .expect("DSH settings namespaces");
    for key in ["llm-pi-ai", "agent-default-model"] {
        let row = sections
            .iter()
            .find(|row| row["ns"] == key)
            .unwrap_or_else(|| panic!("missing DSH settings namespace {key}"));
        assert!(
            row["value"].to_string().contains("phl-matrix-v4"),
            "DSH did not apply the model in {key}"
        );
    }
    println!("[matrix 0.3] OK: previous cookie accepted, provider and default model active in DSH");
}
