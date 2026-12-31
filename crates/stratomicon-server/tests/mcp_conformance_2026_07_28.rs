// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Standard conformance integration tests modeling the official MCP `2026-07-28` conformance
//! suite (`server-stateless` / SEP-2575, `http-standard-headers` / SEP-2243,
//! `sep-2164-resource-not-found`, `sep-2549` / `CACH-001` caching hints, `dns-rebinding-protection`,
//! JSON-RPC 2.0 framing, real TCP wire framing, and `stdio` transport parity).

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, HeaderMap, Method, Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::{CoreApi, RuntimeMode};
    use stratomicon_library::encode_base64;
    use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};
    use stratomicon_server::{
        build_router, handle_mcp_raw_message, run_stdio_loop, spawn_http_server, McpOutcome,
        ServerState, MAX_HTTP_BODY_BYTES, MAX_MCP_HEADER_VALUE_BYTES, MAX_MCP_MESSAGE_BYTES,
        MAX_MCP_META_ENTRIES, MAX_MCP_META_KEY_BYTES, MCP_PROTOCOL_VERSION,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpStream;
    use tower::ServiceExt;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    struct HeaderRejectionCase<'a> {
        expected_header: &'a str,
        headers: Vec<(&'a str, &'a str)>,
        label: &'a str,
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-mcp-conformance-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    fn meta_with_version(version: &str, capabilities: Value, client_info: Option<Value>) -> Value {
        let mut map = JsonMap::new();
        map.insert(
            "io.modelcontextprotocol/protocolVersion".to_owned(),
            Value::String(version.to_owned()),
        );
        map.insert(
            "io.modelcontextprotocol/clientCapabilities".to_owned(),
            capabilities,
        );
        if let Some(info) = client_info {
            map.insert("io.modelcontextprotocol/clientInfo".to_owned(), info);
        }
        Value::Object(map)
    }

    fn request_envelope(
        id: &Value,
        method: &str,
        mut params: JsonMap<String, Value>,
        meta: Value,
    ) -> Value {
        params.insert("_meta".to_owned(), meta);
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": Value::Object(params)
        })
    }

    fn standard_request(id: &Value, method: &str, params: JsonMap<String, Value>) -> Value {
        request_envelope(
            id,
            method,
            params,
            meta_with_version(MCP_PROTOCOL_VERSION, json!({}), None),
        )
    }

    fn assert_no_forbidden_mcp_error_code(body: &Value) {
        if let Some(code) = body.pointer("/error/code").and_then(Value::as_i64) {
            assert!(
                !(-32019..=-32000).contains(&code) && !(-32099..=-32023).contains(&code),
                "server emitted forbidden MCP error code {code} in {body}"
            );
            assert_ne!(code, -32002, "retired -32002 must never be emitted");
            assert_ne!(code, -32042, "retired -32042 must never be emitted");
        }
    }

    fn assert_complete_result_envelope(result: &Value, expected_cache: Option<(u64, &str)>) {
        assert_eq!(result["resultType"], json!("complete"));
        let server_info = &result["_meta"]["io.modelcontextprotocol/serverInfo"];
        assert_eq!(server_info["name"], json!("stratomicon-server"));
        assert_eq!(server_info["title"], json!("Stratomicon Server"));
        assert!(server_info["version"]
            .as_str()
            .is_some_and(|version| !version.is_empty()));
        if let Some((ttl_ms, scope)) = expected_cache {
            assert_eq!(result["ttlMs"], json!(ttl_ms));
            assert_eq!(result["cacheScope"], json!(scope));
        } else {
            assert!(result.get("ttlMs").is_none());
            assert!(result.get("cacheScope").is_none());
        }
    }

    async fn send_raw_mcp(
        router: &Router,
        method: Method,
        headers: &[(&str, &str)],
        body_bytes: Vec<u8>,
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut builder = Request::builder().method(method).uri("/mcp");
        for &(name, value) in headers {
            builder = builder.header(name, value);
        }
        let request = builder
            .body(Body::from(body_bytes))
            .expect("raw MCP request must build");
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("router oneshot must not error");
        let status = response.status();
        let response_headers = response.headers().clone();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("body must collect")
            .to_bytes()
            .to_vec();
        (status, response_headers, bytes)
    }

    async fn post_raw_json(
        router: &Router,
        headers: &[(&str, &str)],
        payload: &Value,
    ) -> (StatusCode, HeaderMap, Value) {
        let (status, response_headers, bytes) = send_raw_mcp(
            router,
            Method::POST,
            headers,
            payload.to_string().into_bytes(),
        )
        .await;
        let parsed = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).expect("JSON response expected")
        };
        assert_no_forbidden_mcp_error_code(&parsed);
        (status, response_headers, parsed)
    }

    async fn post_standard_mcp(
        router: &Router,
        payload: &Value,
        method: &str,
        mcp_name: Option<&str>,
    ) -> (StatusCode, HeaderMap, Value) {
        let mut headers = vec![
            ("content-type", "application/json"),
            ("accept", "application/json, text/event-stream"),
            ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
            ("mcp-method", method),
        ];
        if let Some(name) = mcp_name {
            headers.push(("mcp-name", name));
        }
        post_raw_json(router, &headers, payload).await
    }

    async fn send_raw_tcp_request(address: SocketAddr, raw_request: &str) -> String {
        let mut stream = TcpStream::connect(address)
            .await
            .expect("loopback TCP connect");
        stream
            .write_all(raw_request.as_bytes())
            .await
            .expect("TCP write");
        stream.flush().await.expect("TCP flush");
        let mut response_bytes = Vec::new();
        stream
            .read_to_end(&mut response_bytes)
            .await
            .expect("TCP read");
        String::from_utf8(response_bytes).expect("UTF-8 HTTP wire response")
    }

    #[tokio::test]
    async fn conformance_sep2575_stateless_discovery_and_direct_calls() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));

        let (direct_status, direct_headers, direct_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(1), "tools/list", JsonMap::new()),
            "tools/list",
            None,
        )
        .await;
        assert_eq!(direct_status, StatusCode::OK);
        assert!(direct_headers.get("mcp-session-id").is_none());
        assert_complete_result_envelope(&direct_body["result"], Some((300_000, "public")));

        let discover_payload =
            standard_request(&json!("disc-1"), "server/discover", JsonMap::new());
        let (discover_status, discover_headers, discover_body) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                ("mcp-method", "server/discover"),
                ("mcp-session-id", "stale-session-id"),
                ("last-event-id", "42"),
            ],
            &discover_payload,
        )
        .await;
        assert_eq!(discover_status, StatusCode::OK);
        assert!(discover_headers.get("mcp-session-id").is_none());
        assert_eq!(discover_body["id"], json!("disc-1"));
        assert_complete_result_envelope(&discover_body["result"], Some((300_000, "public")));
        assert_eq!(
            discover_body["result"]["supportedVersions"],
            json!(["2026-07-28"])
        );
        assert_eq!(
            discover_body["result"]["capabilities"],
            json!({ "prompts": {}, "resources": {}, "tools": {} })
        );
        assert!(discover_body["result"]["instructions"]
            .as_str()
            .is_some_and(|text| !text.is_empty()));

        let first_client = request_envelope(
            &json!(2),
            "prompts/list",
            JsonMap::new(),
            meta_with_version(
                MCP_PROTOCOL_VERSION,
                json!({ "experimental": { "alpha": true } }),
                Some(json!({ "name": "client-alpha", "version": "1.0.0" })),
            ),
        );
        let second_client = request_envelope(
            &json!(3),
            "resources/templates/list",
            JsonMap::new(),
            meta_with_version(
                MCP_PROTOCOL_VERSION,
                json!({}),
                Some(json!({ "name": "client-beta", "version": "2.0.0" })),
            ),
        );
        let (alpha_status, _, alpha_body) =
            post_standard_mcp(&router, &first_client, "prompts/list", None).await;
        let (beta_status, _, beta_body) =
            post_standard_mcp(&router, &second_client, "resources/templates/list", None).await;
        assert_eq!(alpha_status, StatusCode::OK);
        assert_eq!(beta_status, StatusCode::OK);
        assert_complete_result_envelope(&alpha_body["result"], Some((300_000, "public")));
        assert_complete_result_envelope(&beta_body["result"], Some((300_000, "public")));
    }

    #[tokio::test]
    async fn conformance_sep2575_method_not_found_and_unsupported_versions() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));

        for removed_method in [
            "ping",
            "subscriptions/listen",
            "completion/complete",
            "logging/setLevel",
            "resources/subscribe",
            "resources/unsubscribe",
            "unknown/method",
        ] {
            let (status, _, body) = post_standard_mcp(
                &router,
                &standard_request(&json!(10), removed_method, JsonMap::new()),
                removed_method,
                None,
            )
            .await;
            assert_eq!(
                status,
                StatusCode::NOT_FOUND,
                "SEP-2575 requires HTTP 404 for unknown method `{removed_method}`"
            );
            assert_eq!(body["id"], json!(10));
            assert_eq!(body["error"]["code"], json!(-32601));
        }

        for old_version in ["2025-11-25", "2025-03-26", "2024-11-05", "2099-01-01"] {
            let payload = request_envelope(
                &json!(11),
                "server/discover",
                JsonMap::new(),
                meta_with_version(old_version, json!({}), None),
            );
            let (status, _, body) = post_raw_json(
                &router,
                &[
                    ("content-type", "application/json"),
                    ("accept", "application/json, text/event-stream"),
                    ("mcp-protocol-version", old_version),
                    ("mcp-method", "server/discover"),
                ],
                &payload,
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(body["id"], json!(11));
            assert_eq!(body["error"]["code"], json!(-32022));
            assert_eq!(
                body["error"]["data"],
                json!({ "supported": ["2026-07-28"], "requested": old_version })
            );
        }
    }

    #[tokio::test]
    async fn conformance_sep2575_legacy_initialize_diagnostics_across_steps() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));
        let legacy_no_meta = json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "initialize",
            "params": { "protocolVersion": "2025-11-25", "capabilities": {} }
        });
        let init_old_meta = request_envelope(
            &json!(21),
            "initialize",
            JsonMap::new(),
            meta_with_version("2025-11-25", json!({}), None),
        );

        let (step4_status, _, step4_body) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
            ],
            &legacy_no_meta,
        )
        .await;
        assert_eq!(step4_status, StatusCode::BAD_REQUEST);
        assert_eq!(step4_body["error"]["code"], json!(-32020));
        assert!(step4_body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("2026-07-28"));

        let (step5_status, _, step5_body) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", "2025-11-25"),
                ("mcp-method", "initialize"),
            ],
            &legacy_no_meta,
        )
        .await;
        assert_eq!(step5_status, StatusCode::BAD_REQUEST);
        assert_eq!(step5_body["error"]["code"], json!(-32602));
        assert!(step5_body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("2026-07-28"));

        let (step6_status, _, step6_body) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", "2026-07-28"),
                ("mcp-method", "initialize"),
            ],
            &init_old_meta,
        )
        .await;
        assert_eq!(step6_status, StatusCode::BAD_REQUEST);
        assert_eq!(step6_body["error"]["code"], json!(-32020));
        assert!(step6_body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("2026-07-28"));

        let (step7_status, _, step7_body) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", "2025-11-25"),
                ("mcp-method", "initialize"),
            ],
            &init_old_meta,
        )
        .await;
        assert_eq!(step7_status, StatusCode::BAD_REQUEST);
        assert_eq!(step7_body["error"]["code"], json!(-32022));
        assert_eq!(
            step7_body["error"]["data"]["supported"],
            json!(["2026-07-28"])
        );
        assert!(step7_body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("2026-07-28"));

        let (step8_status, _, step8_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(22), "initialize", JsonMap::new()),
            "initialize",
            None,
        )
        .await;
        assert_eq!(step8_status, StatusCode::NOT_FOUND);
        assert_eq!(step8_body["error"]["code"], json!(-32601));
        assert!(step8_body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("2026-07-28"));
    }

    #[tokio::test]
    async fn conformance_sep2243_required_and_duplicate_http_headers() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));
        let discover = standard_request(&json!(1), "server/discover", JsonMap::new());
        let cases = [
            HeaderRejectionCase {
                expected_header: "MCP-Protocol-Version",
                headers: vec![
                    ("content-type", "application/json"),
                    ("accept", "application/json, text/event-stream"),
                    ("mcp-method", "server/discover"),
                ],
                label: "missing protocol version",
            },
            HeaderRejectionCase {
                expected_header: "Mcp-Method",
                headers: vec![
                    ("content-type", "application/json"),
                    ("accept", "application/json, text/event-stream"),
                    ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                ],
                label: "missing method header",
            },
            HeaderRejectionCase {
                expected_header: "MCP-Protocol-Version",
                headers: vec![
                    ("content-type", "application/json"),
                    ("accept", "application/json, text/event-stream"),
                    ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                    ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                    ("mcp-method", "server/discover"),
                ],
                label: "duplicate MCP-Protocol-Version",
            },
            HeaderRejectionCase {
                expected_header: "Mcp-Method",
                headers: vec![
                    ("content-type", "application/json"),
                    ("accept", "application/json, text/event-stream"),
                    ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                    ("mcp-method", "server/discover"),
                    ("mcp-method", "server/discover"),
                ],
                label: "duplicate Mcp-Method",
            },
            HeaderRejectionCase {
                expected_header: "Mcp-Method",
                headers: vec![
                    ("content-type", "application/json"),
                    ("accept", "application/json, text/event-stream"),
                    ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                    ("mcp-method", "tools/list"),
                ],
                label: "mismatched Mcp-Method",
            },
            HeaderRejectionCase {
                expected_header: "Mcp-Method",
                headers: vec![
                    ("content-type", "application/json"),
                    ("accept", "application/json, text/event-stream"),
                    ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                    ("mcp-method", "=?base64?c2VydmVyL2Rpc2NvdmVy?="),
                ],
                label: "base64 sentinel not decoded on Mcp-Method",
            },
            HeaderRejectionCase {
                expected_header: "MCP-Protocol-Version",
                headers: vec![
                    ("content-type", "application/json"),
                    ("accept", "application/json, text/event-stream"),
                    ("mcp-protocol-version", "=?base64?MjAyNi0wNy0yOA==?="),
                    ("mcp-method", "server/discover"),
                ],
                label: "base64 sentinel not decoded on MCP-Protocol-Version",
            },
        ];

        for case in cases {
            let (status, _, body) = post_raw_json(&router, &case.headers, &discover).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{}", case.label);
            assert_eq!(body["error"]["code"], json!(-32020), "{}", case.label);
            assert_eq!(
                body["error"]["data"]["header"],
                json!(case.expected_header),
                "{}",
                case.label
            );
        }
    }

    #[tokio::test]
    async fn conformance_sep2243_header_validation_step_precedence() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));

        // Step 4 precedes Step 5: missing Mcp-Name on tools/call with missing _meta -> -32020.
        let missing_meta_tool = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "get_runtime_status" }
        });
        let (step4_status, _, step4_body) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                ("mcp-method", "tools/call"),
            ],
            &missing_meta_tool,
        )
        .await;
        assert_eq!(step4_status, StatusCode::BAD_REQUEST);
        assert_eq!(step4_body["error"]["code"], json!(-32020));
        assert_eq!(step4_body["error"]["data"]["header"], json!("Mcp-Name"));

        // Step 9a precedes Step 9b: non-string params.name fails with -32602 (HTTP 200).
        let mut non_string_name = JsonMap::new();
        non_string_name.insert("name".to_owned(), json!(123));
        let (target_type_status, _, target_type_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(3), "tools/call", non_string_name),
            "tools/call",
            Some("get_runtime_status"),
        )
        .await;
        assert_eq!(target_type_status, StatusCode::OK);
        assert_eq!(target_type_body["error"]["code"], json!(-32602));

        // Step 9b precedes Step 9c: mismatched Mcp-Name returns -32020 (400) before arguments/requestState.
        let mut bad_args_mismatch = JsonMap::new();
        bad_args_mismatch.insert("name".to_owned(), json!("get_runtime_status"));
        bad_args_mismatch.insert("requestState".to_owned(), json!("forbidden-state"));
        bad_args_mismatch.insert("arguments".to_owned(), json!("not-an-object"));
        let (name_mismatch_status, _, name_mismatch_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(4), "tools/call", bad_args_mismatch),
            "tools/call",
            Some("different_tool"),
        )
        .await;
        assert_eq!(name_mismatch_status, StatusCode::BAD_REQUEST);
        assert_eq!(name_mismatch_body["error"]["code"], json!(-32020));
        assert_eq!(
            name_mismatch_body["error"]["data"]["header"],
            json!("Mcp-Name")
        );

        // Extra valid Mcp-Name & Mcp-Param-* on tools/list pass; oversized Mcp-Param-* returns -32020.
        let (extra_ok_status, _, _) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                ("mcp-method", "tools/list"),
                ("mcp-name", "ignored_when_valid"),
                ("mcp-param-custom", "allowed-value"),
            ],
            &standard_request(&json!(5), "tools/list", JsonMap::new()),
        )
        .await;
        assert_eq!(extra_ok_status, StatusCode::OK);

        let oversized_value = "a".repeat(MAX_MCP_HEADER_VALUE_BYTES + 1);
        let (oversized_status, _, oversized_body) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                ("mcp-method", "tools/list"),
                ("mcp-param-huge", oversized_value.as_str()),
            ],
            &standard_request(&json!(6), "tools/list", JsonMap::new()),
        )
        .await;
        assert_eq!(oversized_status, StatusCode::BAD_REQUEST);
        assert_eq!(oversized_body["error"]["code"], json!(-32020));
        assert_eq!(
            oversized_body["error"]["data"]["header"],
            json!("mcp-param-huge")
        );
    }

    #[tokio::test]
    async fn conformance_sep2243_base64_sentinel_utf8_resources_and_edge_cases() {
        let vault_dir = unique_temp_dir("utf8-sentinel");
        fs::create_dir_all(vault_dir.join("docs")).expect("docs dir");
        fs::write(
            vault_dir.join("docs").join("世界.txt"),
            "Unicode vault content",
        )
        .expect("seed unicode file");

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .open_vault(Some(vault_dir.to_str().expect("utf8 path")), false)
            .expect("vault must open");
        let router = build_router(state);

        let unicode_uri = "stratomicon://files/docs/世界.txt";
        let sentinel_header = format!("=?base64?{}?=", encode_base64(unicode_uri.as_bytes()));
        let mut read_params = JsonMap::new();
        read_params.insert("uri".to_owned(), json!(unicode_uri));
        let (read_status, _, read_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(1), "resources/read", read_params),
            "resources/read",
            Some(&sentinel_header),
        )
        .await;
        assert_eq!(read_status, StatusCode::OK);
        assert_complete_result_envelope(&read_body["result"], Some((0, "private")));
        assert_eq!(
            read_body["result"]["contents"][0]["text"],
            json!("Unicode vault content")
        );

        let mut status_params = JsonMap::new();
        status_params.insert("name".to_owned(), json!("get_runtime_status"));
        let padded_sentinel = format!("=?base64?{}?=", encode_base64(b" get_runtime_status "));
        let (padded_status, _, padded_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(2), "tools/call", status_params),
            "tools/call",
            Some(&padded_sentinel),
        )
        .await;
        assert_eq!(padded_status, StatusCode::BAD_REQUEST);
        assert_eq!(padded_body["error"]["code"], json!(-32020));
        assert_eq!(padded_body["error"]["data"]["header"], json!("Mcp-Name"));

        let literal_name = "=?base64?Zm9v?=";
        let double_encoded = format!("=?base64?{}?=", encode_base64(literal_name.as_bytes()));
        let mut literal_params = JsonMap::new();
        literal_params.insert("name".to_owned(), json!(literal_name));
        let (literal_status, _, literal_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(3), "tools/call", literal_params),
            "tools/call",
            Some(&double_encoded),
        )
        .await;
        assert_eq!(literal_status, StatusCode::OK);
        assert_eq!(literal_body["error"]["code"], json!(-32602));

        let mut empty_name_params = JsonMap::new();
        empty_name_params.insert("name".to_owned(), json!(""));
        let (empty_status, _, empty_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(4), "tools/call", empty_name_params),
            "tools/call",
            Some("=?base64??="),
        )
        .await;
        assert_eq!(empty_status, StatusCode::OK);
        assert_eq!(empty_body["error"]["code"], json!(-32602));

        for bad_sentinel in ["=?base64?Zm9v", "=?base64?Zh==?=", "=?base64?/w==?="] {
            let (bad_status, _, bad_body) = post_standard_mcp(
                &router,
                &standard_request(&json!(5), "tools/list", JsonMap::new()),
                "tools/list",
                Some(bad_sentinel),
            )
            .await;
            assert_eq!(bad_status, StatusCode::BAD_REQUEST, "{bad_sentinel}");
            assert_eq!(bad_body["error"]["code"], json!(-32020), "{bad_sentinel}");
            assert_eq!(bad_body["error"]["data"]["header"], json!("Mcp-Name"));
        }

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[tokio::test]
    async fn conformance_jsonrpc_framing_and_request_ids() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));
        let json_headers = [
            ("content-type", "application/json"),
            ("accept", "application/json, text/event-stream"),
            ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
            ("mcp-method", "server/discover"),
        ];

        let (utf8_status, _, utf8_bytes) =
            send_raw_mcp(&router, Method::POST, &json_headers, vec![0xFF, 0xFE]).await;
        let utf8_body: Value = serde_json::from_slice(&utf8_bytes).expect("JSON error");
        assert_eq!(utf8_status, StatusCode::BAD_REQUEST);
        assert_eq!(utf8_body["error"]["code"], json!(-32700));
        assert!(utf8_body.get("id").is_none());

        for bad_id in [
            json!(null),
            json!(1.0),
            json!(1.5),
            json!(true),
            json!([]),
            json!({}),
        ] {
            let payload = standard_request(&bad_id, "server/discover", JsonMap::new());
            let (status, _, body) = post_raw_json(&router, &json_headers, &payload).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "bad id {bad_id}");
            assert_eq!(body["error"]["code"], json!(-32600), "bad id {bad_id}");
            assert!(body.get("id").is_none(), "bad id must omit id: {body}");
        }

        for bad_envelope in [
            json!({ "jsonrpc": "2.0", "id": 9, "result": {} }),
            json!({ "jsonrpc": "2.0", "id": 9, "method": "server/discover", "result": {} }),
            json!({ "jsonrpc": "1.0", "id": 9, "method": "server/discover" }),
            json!({ "jsonrpc": "2.0", "id": 9, "method": 42 }),
        ] {
            let (status, _, body) = post_raw_json(&router, &json_headers, &bad_envelope).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{bad_envelope}");
            assert_eq!(body["error"]["code"], json!(-32600));
            assert_eq!(body["id"], json!(9));
        }

        for valid_id in [json!(""), json!("req-1"), json!(0), json!(-7), json!(42)] {
            let payload = standard_request(&valid_id, "server/discover", JsonMap::new());
            let (status, _, body) = post_raw_json(&router, &json_headers, &payload).await;
            assert_eq!(status, StatusCode::OK, "valid id {valid_id}");
            assert_eq!(body["id"], valid_id);
        }
    }

    fn build_invalid_meta_payloads() -> Vec<Value> {
        let mut too_many_meta = JsonMap::new();
        too_many_meta.insert(
            "io.modelcontextprotocol/protocolVersion".to_owned(),
            json!(MCP_PROTOCOL_VERSION),
        );
        too_many_meta.insert(
            "io.modelcontextprotocol/clientCapabilities".to_owned(),
            json!({}),
        );
        for index in 0..MAX_MCP_META_ENTRIES {
            too_many_meta.insert(format!("k{index}"), json!(index));
        }
        let mut oversized_key_meta = JsonMap::new();
        oversized_key_meta.insert(
            "io.modelcontextprotocol/protocolVersion".to_owned(),
            json!(MCP_PROTOCOL_VERSION),
        );
        oversized_key_meta.insert(
            "io.modelcontextprotocol/clientCapabilities".to_owned(),
            json!({}),
        );
        oversized_key_meta.insert("a".repeat(MAX_MCP_META_KEY_BYTES + 1), json!(true));

        vec![
            json!({ "jsonrpc": "2.0", "id": "m1", "method": "server/discover" }),
            json!({ "jsonrpc": "2.0", "id": "m2", "method": "server/discover", "params": null }),
            json!({ "jsonrpc": "2.0", "id": "m3", "method": "server/discover", "params": { "_meta": [] } }),
            request_envelope(
                &json!("m4"),
                "server/discover",
                JsonMap::new(),
                Value::Object(too_many_meta),
            ),
            request_envelope(
                &json!("m5"),
                "server/discover",
                JsonMap::new(),
                Value::Object(oversized_key_meta),
            ),
            request_envelope(
                &json!("m6"),
                "server/discover",
                JsonMap::new(),
                json!({
                    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "Bad.Prefix/key": 1
                }),
            ),
            request_envelope(
                &json!("m7"),
                "server/discover",
                JsonMap::new(),
                json!({
                    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": [],
                }),
            ),
            request_envelope(
                &json!("m8"),
                "server/discover",
                JsonMap::new(),
                json!({
                    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "io.modelcontextprotocol/clientInfo": { "name": "only-name" }
                }),
            ),
            request_envelope(
                &json!("m9"),
                "server/discover",
                JsonMap::new(),
                json!({
                    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "progressToken": true
                }),
            ),
        ]
    }

    #[tokio::test]
    async fn conformance_request_meta_validation() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));
        let json_headers = [
            ("content-type", "application/json"),
            ("accept", "application/json, text/event-stream"),
            ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
            ("mcp-method", "server/discover"),
        ];

        for payload in build_invalid_meta_payloads() {
            let (status, _, body) = post_raw_json(&router, &json_headers, &payload).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{payload}");
            assert_eq!(body["error"]["code"], json!(-32602), "{payload}");
            assert_eq!(body["id"], payload["id"]);
        }

        let valid_optional_meta = request_envelope(
            &json!("opt-meta"),
            "server/discover",
            JsonMap::new(),
            json!({
                "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {},
                "progressToken": "tok-1",
                "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                "io.modelcontextprotocol/logLevel": "debug",
                "com.example/custom_key": 42
            }),
        );
        let (ok_status, _, _) = post_raw_json(&router, &json_headers, &valid_optional_meta).await;
        assert_eq!(ok_status, StatusCode::OK);
    }

    #[tokio::test]
    async fn conformance_http_notifications_validation() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));
        let accepted_notification = json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": 1 }
        });
        let (accepted_status, _, accepted_bytes) = send_raw_mcp(
            &router,
            Method::POST,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-method", "notifications/cancelled"),
            ],
            accepted_notification.to_string().into_bytes(),
        )
        .await;
        assert_eq!(accepted_status, StatusCode::ACCEPTED);
        assert_eq!(accepted_bytes, b"");

        let bad_params_notification = json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": [1]
        });
        let (bad_params_status, _, bad_params_body) = post_raw_json(
            &router,
            &[("content-type", "application/json")],
            &bad_params_notification,
        )
        .await;
        assert_eq!(bad_params_status, StatusCode::BAD_REQUEST);
        assert_eq!(bad_params_body["error"]["code"], json!(-32600));
        assert!(bad_params_body.get("id").is_none());

        let (mismatch_status, _, mismatch_body) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("mcp-method", "wrong/method"),
            ],
            &accepted_notification,
        )
        .await;
        assert_eq!(mismatch_status, StatusCode::BAD_REQUEST);
        assert_eq!(mismatch_body["error"]["code"], json!(-32020));
        assert!(mismatch_body.get("id").is_none());
    }

    #[tokio::test]
    async fn conformance_dns_rebinding_host_origin_cors_and_bearer_auth() {
        let state = ServerState::new(RuntimeMode::LocalVault)
            .with_auth_token(Some("conformance-secret".to_owned()));
        let router = build_router(state);
        let discover_bytes = standard_request(&json!(1), "server/discover", JsonMap::new())
            .to_string()
            .into_bytes();

        let (host_status, _, host_bytes) = send_raw_mcp(
            &router,
            Method::OPTIONS,
            &[("host", "attacker.example:3847")],
            Vec::new(),
        )
        .await;
        assert_eq!(host_status, StatusCode::MISDIRECTED_REQUEST);
        assert_eq!(
            serde_json::from_slice::<Value>(&host_bytes).expect("JSON")["code"],
            json!("forbidden_host")
        );

        let (dup_host_status, _, _) = send_raw_mcp(
            &router,
            Method::POST,
            &[("host", "127.0.0.1:3847"), ("host", "localhost:3847")],
            discover_bytes.clone(),
        )
        .await;
        assert_eq!(dup_host_status, StatusCode::MISDIRECTED_REQUEST);

        let (dup_origin_status, _, dup_origin_bytes) = send_raw_mcp(
            &router,
            Method::POST,
            &[
                ("origin", "http://127.0.0.1:3847"),
                ("origin", "http://localhost:3847"),
            ],
            discover_bytes.clone(),
        )
        .await;
        assert_eq!(dup_origin_status, StatusCode::FORBIDDEN);
        assert_eq!(
            serde_json::from_slice::<Value>(&dup_origin_bytes).expect("JSON")["code"],
            json!("forbidden_origin")
        );

        let (opt_status, opt_headers, _) = send_raw_mcp(
            &router,
            Method::OPTIONS,
            &[("host", "[::1]:3847"), ("origin", "http://localhost:3847")],
            Vec::new(),
        )
        .await;
        assert_eq!(opt_status, StatusCode::NO_CONTENT);
        assert_eq!(
            opt_headers
                .get(header::ACCESS_CONTROL_ALLOW_METHODS)
                .and_then(|value| value.to_str().ok()),
            Some("GET, HEAD, POST, OPTIONS")
        );
        let allow_headers = opt_headers
            .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        assert!(allow_headers.contains("MCP-Protocol-Version"));
        assert!(allow_headers.contains("Mcp-Method"));
        assert!(allow_headers.contains("Mcp-Name"));
        let expose_headers = opt_headers
            .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        assert!(!expose_headers.contains("Mcp-Session-Id"));

        let (unauth_status, unauth_headers, _) =
            send_raw_mcp(&router, Method::POST, &[], discover_bytes).await;
        assert_eq!(unauth_status, StatusCode::UNAUTHORIZED);
        assert_eq!(
            unauth_headers
                .get(header::WWW_AUTHENTICATE)
                .and_then(|value| value.to_str().ok()),
            Some("Bearer")
        );
    }

    #[tokio::test]
    async fn conformance_http_method_media_negotiation_limits_and_mcp_gating() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let router = build_router(state.clone());

        let (head_status, head_headers, _) =
            send_raw_mcp(&router, Method::HEAD, &[], Vec::new()).await;
        assert_eq!(head_status, StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(
            head_headers
                .get(header::ALLOW)
                .and_then(|value| value.to_str().ok()),
            Some("POST")
        );

        let oversized = vec![b' '; MAX_HTTP_BODY_BYTES + 1];
        let (status_415, _, body_415) = send_raw_mcp(
            &router,
            Method::POST,
            &[("content-type", "application/json; charset=latin1")],
            oversized.clone(),
        )
        .await;
        assert_eq!(status_415, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(
            serde_json::from_slice::<Value>(&body_415).expect("415 JSON")["code"],
            json!("unsupported_media_type")
        );

        let (status_406, _, body_406) = send_raw_mcp(
            &router,
            Method::POST,
            &[
                ("content-type", "application/json; charset=\"UTF-8\""),
                ("accept", "application/json;q=0, */*;q=1"),
            ],
            oversized.clone(),
        )
        .await;
        assert_eq!(status_406, StatusCode::NOT_ACCEPTABLE);
        assert_eq!(
            serde_json::from_slice::<Value>(&body_406).expect("406 JSON")["code"],
            json!("not_acceptable")
        );

        let (status_413, _, body_413) = send_raw_mcp(
            &router,
            Method::POST,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
            ],
            oversized,
        )
        .await;
        assert_eq!(status_413, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(
            serde_json::from_slice::<Value>(&body_413).expect("413 JSON")["code"],
            json!("payload_too_large")
        );

        state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "mcp_enabled".to_owned(),
                scope: SettingsScopeDto {
                    kind: "global".to_owned(),
                    name: "server".to_owned(),
                },
                value: json!(false),
            })
            .expect("disable server.mcp_enabled");

        for method in [Method::POST, Method::GET, Method::DELETE, Method::HEAD] {
            let (disabled_status, _, _) =
                send_raw_mcp(&router, method.clone(), &[], Vec::new()).await;
            assert_eq!(
                disabled_status,
                StatusCode::NOT_FOUND,
                "disabled HTTP /mcp must return 404 for {method}"
            );
        }
        let (opt_disabled, _, _) = send_raw_mcp(&router, Method::OPTIONS, &[], Vec::new()).await;
        assert_eq!(opt_disabled, StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn conformance_sep2164_resource_not_found_and_closed_vault_listing() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));

        let (list_status, _, list_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(1), "resources/list", JsonMap::new()),
            "resources/list",
            None,
        )
        .await;
        assert_eq!(list_status, StatusCode::OK);
        assert_complete_result_envelope(&list_body["result"], Some((0, "private")));
        assert_eq!(
            list_body["result"]["resources"]
                .as_array()
                .expect("resources array")
                .len(),
            4
        );

        for bad_uri in [
            "https://example.com/note",
            "stratomicon://unknown",
            "stratomicon://config",
            "stratomicon://entities/4wElC0mE1a",
            "stratomicon://files/notes.txt",
            "stratomicon://files/../secret.txt",
        ] {
            let mut params = JsonMap::new();
            params.insert("uri".to_owned(), json!(bad_uri));
            let (status, _, body) = post_standard_mcp(
                &router,
                &standard_request(&json!(2), "resources/read", params),
                "resources/read",
                Some(bad_uri),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "URI {bad_uri}");
            assert_eq!(body["error"]["code"], json!(-32602), "URI {bad_uri}");
            assert_eq!(
                body["error"]["data"]["uri"],
                json!(bad_uri),
                "URI {bad_uri}"
            );
        }
    }

    #[tokio::test]
    async fn conformance_cursor_and_request_state_guardrails() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));

        let cursor_cases = [
            ("tools/list", json!("next-page")),
            ("tools/list", Value::Null),
            ("resources/list", json!("next-page")),
            ("resources/list", Value::Null),
            ("resources/templates/list", json!("next-page")),
            ("resources/templates/list", Value::Null),
            ("prompts/list", json!("next-page")),
            ("prompts/list", Value::Null),
        ];
        for (list_method, cursor_value) in cursor_cases {
            let mut params = JsonMap::new();
            params.insert("cursor".to_owned(), cursor_value);
            let (status, _, body) = post_standard_mcp(
                &router,
                &standard_request(&json!(3), list_method, params),
                list_method,
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{list_method}");
            assert_eq!(body["error"]["code"], json!(-32602), "{list_method}");
        }

        let mut tool_request_state = JsonMap::new();
        tool_request_state.insert("name".to_owned(), json!("get_runtime_status"));
        tool_request_state.insert("requestState".to_owned(), Value::Null);
        let (tool_rs_status, _, tool_rs_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(4), "tools/call", tool_request_state),
            "tools/call",
            Some("get_runtime_status"),
        )
        .await;
        assert_eq!(tool_rs_status, StatusCode::OK);
        assert_eq!(tool_rs_body["error"]["code"], json!(-32602));

        let mut resource_request_state = JsonMap::new();
        resource_request_state.insert("uri".to_owned(), json!("stratomicon://runtime/status"));
        resource_request_state.insert("requestState".to_owned(), json!("tok"));
        let (res_rs_status, _, res_rs_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(5), "resources/read", resource_request_state),
            "resources/read",
            Some("stratomicon://runtime/status"),
        )
        .await;
        assert_eq!(res_rs_status, StatusCode::OK);
        assert_eq!(res_rs_body["error"]["code"], json!(-32602));

        let mut prompt_request_state = JsonMap::new();
        prompt_request_state.insert("name".to_owned(), json!("draft_nom_entity"));
        prompt_request_state.insert("requestState".to_owned(), Value::Null);
        let (prompt_rs_status, _, prompt_rs_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(6), "prompts/get", prompt_request_state),
            "prompts/get",
            Some("draft_nom_entity"),
        )
        .await;
        assert_eq!(prompt_rs_status, StatusCode::OK);
        assert_eq!(prompt_rs_body["error"]["code"], json!(-32602));
    }

    #[tokio::test]
    async fn conformance_tool_and_prompt_argument_guardrails() {
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));

        let mut null_tool_args = JsonMap::new();
        null_tool_args.insert("name".to_owned(), json!("get_runtime_status"));
        null_tool_args.insert("arguments".to_owned(), Value::Null);
        let (null_args_status, _, null_args_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(7), "tools/call", null_tool_args),
            "tools/call",
            Some("get_runtime_status"),
        )
        .await;
        assert_eq!(null_args_status, StatusCode::OK);
        assert_eq!(null_args_body["error"]["code"], json!(-32602));

        let mut bad_prompt_args = JsonMap::new();
        bad_prompt_args.insert("name".to_owned(), json!("draft_nom_entity"));
        bad_prompt_args.insert("arguments".to_owned(), json!({ "title": 123 }));
        let (prompt_args_status, _, prompt_args_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(8), "prompts/get", bad_prompt_args),
            "prompts/get",
            Some("draft_nom_entity"),
        )
        .await;
        assert_eq!(prompt_args_status, StatusCode::OK);
        assert_eq!(prompt_args_body["error"]["code"], json!(-32602));

        let mut extra_tool_args = JsonMap::new();
        extra_tool_args.insert("name".to_owned(), json!("get_runtime_status"));
        extra_tool_args.insert("arguments".to_owned(), json!({ "unexpected": true }));
        let (extra_args_status, _, extra_args_body) = post_standard_mcp(
            &router,
            &standard_request(&json!(9), "tools/call", extra_tool_args),
            "tools/call",
            Some("get_runtime_status"),
        )
        .await;
        assert_eq!(extra_args_status, StatusCode::OK);
        assert_complete_result_envelope(&extra_args_body["result"], None);
        assert_eq!(extra_args_body["result"]["isError"], json!(true));
        assert_eq!(
            extra_args_body["result"]["structuredContent"]["code"],
            json!("invalid_tool_arguments")
        );
    }

    #[tokio::test]
    async fn conformance_real_tcp_loopback_wire_framing() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let handle = spawn_http_server(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0), state)
            .await
            .expect("spawn loopback HTTP server");
        let address = handle.local_addr();

        let discover_json =
            standard_request(&json!(1), "server/discover", JsonMap::new()).to_string();
        let ok_wire = send_raw_tcp_request(
            address,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nMCP-Protocol-Version: 2026-07-28\r\nMcp-Method: server/discover\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                address.port(),
                discover_json.len(),
                discover_json
            ),
        )
        .await;
        assert!(ok_wire.starts_with("HTTP/1.1 200 OK\r\n"), "{ok_wire}");
        assert!(!ok_wire.to_ascii_lowercase().contains("mcp-session-id:"));

        let bad_host_wire = send_raw_tcp_request(
            address,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: evil.example:{}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
                address.port()
            ),
        )
        .await;
        assert!(
            bad_host_wire.starts_with("HTTP/1.1 421 "),
            "expected 421 Misdirected Request: {bad_host_wire}"
        );

        let get_wire = send_raw_tcp_request(
            address,
            &format!(
                "GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                address.port()
            ),
        )
        .await;
        assert!(get_wire.starts_with("HTTP/1.1 405 "), "{get_wire}");
        assert!(get_wire.to_ascii_lowercase().contains("allow: post"));

        let ping_json = standard_request(&json!(2), "ping", JsonMap::new()).to_string();
        let ping_wire = send_raw_tcp_request(
            address,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nMCP-Protocol-Version: 2026-07-28\r\nMcp-Method: ping\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                address.port(),
                ping_json.len(),
                ping_json
            ),
        )
        .await;
        assert!(ping_wire.starts_with("HTTP/1.1 404 "), "{ping_wire}");
        assert!(ping_wire.contains("-32601"));

        let notif_json =
            json!({ "jsonrpc": "2.0", "method": "notifications/cancelled" }).to_string();
        let notif_wire = send_raw_tcp_request(
            address,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                address.port(),
                notif_json.len(),
                notif_json
            ),
        )
        .await;
        assert!(notif_wire.starts_with("HTTP/1.1 202 "), "{notif_wire}");

        handle.stop().await;
    }

    #[tokio::test]
    async fn conformance_stdio_parity_and_boundary_framing() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "mcp_enabled".to_owned(),
                scope: SettingsScopeDto {
                    kind: "global".to_owned(),
                    name: "server".to_owned(),
                },
                value: json!(false),
            })
            .expect("disable HTTP server.mcp_enabled");

        let mut missing_res_params = JsonMap::new();
        missing_res_params.insert("uri".to_owned(), json!("stratomicon://entities/missing000"));
        let read_missing =
            standard_request(&json!(10), "resources/read", missing_res_params).to_string();
        let exact_boundary_valid = {
            let prefix = format!(
                "{{\"jsonrpc\":\"2.0\",\"id\":11,\"method\":\"server/discover\",\"params\":{{\"_meta\":{{\"io.modelcontextprotocol/protocolVersion\":\"{MCP_PROTOCOL_VERSION}\",\"io.modelcontextprotocol/clientCapabilities\":{{}}}}}}}}"
            );
            let padding = MAX_MCP_MESSAGE_BYTES - prefix.len();
            format!("{}{prefix}", " ".repeat(padding))
        };
        assert_eq!(exact_boundary_valid.len(), MAX_MCP_MESSAGE_BYTES);

        let stream = format!("{read_missing}\n   \n{exact_boundary_valid}\n");
        let mut output = Vec::new();
        run_stdio_loop(&state, BufReader::new(stream.as_bytes()), &mut output)
            .await
            .expect("stdio loop must succeed even when HTTP mcp_enabled=false");
        let text = String::from_utf8(output).expect("utf8 stdio output");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);

        let first: Value = serde_json::from_str(lines[0]).expect("line 1 JSON");
        assert_no_forbidden_mcp_error_code(&first);
        assert_eq!(first["id"], json!(10));
        assert_eq!(first["error"]["code"], json!(-32602));
        assert_eq!(
            first["error"]["data"]["uri"],
            json!("stratomicon://entities/missing000")
        );

        let second: Value = serde_json::from_str(lines[1]).expect("line 2 JSON");
        assert_eq!(second["id"], json!(11));
        assert_complete_result_envelope(&second["result"], Some((300_000, "public")));
    }

    #[tokio::test]
    async fn regression_audit_poisoned_prompt_plugin_payload_and_oversized_param_header_name() {
        // Bug 3: draft_nom_entity must return -32603 on poisoned core mutex rather than swallowing it.
        let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let poisoned_core = Arc::clone(&shared_core);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _guard = poisoned_core.lock().expect("lock before panic");
            assert_eq!(0, 1, "intentional poison");
        }));
        let poisoned_state = ServerState::from_shared_core(shared_core);
        let mut draft_params = JsonMap::new();
        draft_params.insert("name".to_owned(), json!("draft_nom_entity"));
        draft_params.insert("arguments".to_owned(), json!({ "title": "Sprint Plan" }));
        let draft_request = standard_request(&json!(1), "prompts/get", draft_params).to_string();
        let outcome = handle_mcp_raw_message(&poisoned_state, draft_request.as_bytes());
        let McpOutcome::Response { payload, .. } = outcome else {
            assert_eq!(0, 1, "expected JSON-RPC error response");
            return;
        };
        assert_eq!(payload["error"]["code"], json!(-32603));

        // Bug 4: invoke_plugin_command must reject non-object payload values per its inputSchema.
        let router = build_router(ServerState::new(RuntimeMode::LocalVault));
        for bad_payload in [json!(123), json!([]), json!("text"), Value::Null] {
            let mut invoke_params = JsonMap::new();
            invoke_params.insert("name".to_owned(), json!("invoke_plugin_command"));
            invoke_params.insert(
                "arguments".to_owned(),
                json!({
                    "pluginId": "pdf",
                    "command": "extract",
                    "payload": bad_payload
                }),
            );
            let (status, _, body) = post_standard_mcp(
                &router,
                &standard_request(&json!(2), "tools/call", invoke_params),
                "tools/call",
                Some("invoke_plugin_command"),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body["result"]["isError"], json!(true));
            assert_eq!(
                body["result"]["structuredContent"]["code"],
                json!("invalid_tool_arguments")
            );
        }

        // Bug 6: oversized Mcp-Param-* header name must fail with -32020 without reflecting full name.
        let long_header_name = format!("mcp-param-{}", "a".repeat(300));
        let (param_status, _, param_body) = post_raw_json(
            &router,
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", MCP_PROTOCOL_VERSION),
                ("mcp-method", "tools/list"),
                (long_header_name.as_str(), "ok"),
            ],
            &standard_request(&json!(3), "tools/list", JsonMap::new()),
        )
        .await;
        assert_eq!(param_status, StatusCode::BAD_REQUEST);
        assert_eq!(param_body["error"]["code"], json!(-32020));
        assert_eq!(param_body["error"]["data"]["header"], json!("Mcp-Param-*"));
    }

    #[tokio::test]
    async fn regression_audit_absolute_uri_host_chunked_error_stalled_shutdown_and_crlf_boundary() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let handle = spawn_http_server(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0), state)
            .await
            .expect("spawn loopback HTTP server");
        let address = handle.local_addr();
        let discover_json =
            standard_request(&json!(1), "server/discover", JsonMap::new()).to_string();

        // Bug 5a: absolute-form URI with foreign authority must fail with 421 even with loopback Host.
        let foreign_uri_wire = send_raw_tcp_request(
            address,
            &format!(
                "POST http://evil.example:{}/mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nAccept: application/json\r\nMCP-Protocol-Version: 2026-07-28\r\nMcp-Method: server/discover\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                address.port(),
                address.port(),
                discover_json.len(),
                discover_json
            ),
        )
        .await;
        assert!(
            foreign_uri_wire.starts_with("HTTP/1.1 421 "),
            "foreign absolute-form URI must return 421: {foreign_uri_wire}"
        );

        // Bug 5c: malformed chunked body below 4 MiB must return 400 (not 413 Payload Too Large).
        let bad_chunk_wire = send_raw_tcp_request(
            address,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nAccept: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nZZZ\r\n",
                address.port()
            ),
        )
        .await;
        assert!(
            bad_chunk_wire.starts_with("HTTP/1.1 400 "),
            "malformed chunked stream must return 400 rather than 413: {bad_chunk_wire}"
        );

        // Bug 5b: stalled POST /mcp body must be cancelled cleanly when handle.stop() is called.
        let mut stalled = TcpStream::connect(address)
            .await
            .expect("connect stalled client");
        stalled
            .write_all(
                format!(
                    "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: 100\r\n\r\n{{",
                    address.port()
                )
                .as_bytes(),
            )
            .await
            .expect("write stalled headers");
        stalled.flush().await.expect("flush stalled headers");
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            tokio::time::timeout(Duration::from_secs(1), handle.stop())
                .await
                .is_ok(),
            "RunningServerHandle::stop() must cancel stalled POST /mcp body promptly"
        );
        drop(stalled);

        // Bug 7: exact MAX_MCP_MESSAGE_BYTES stdio line with CRLF (\r\n) must succeed; +1 must fail.
        let stdio_state = ServerState::new(RuntimeMode::LocalVault);
        let prefix = format!(
            "{{\"jsonrpc\":\"2.0\",\"id\":77,\"method\":\"server/discover\",\"params\":{{\"_meta\":{{\"io.modelcontextprotocol/protocolVersion\":\"{MCP_PROTOCOL_VERSION}\",\"io.modelcontextprotocol/clientCapabilities\":{{}}}}}}}}"
        );
        let exact_crlf = format!(
            "{}{prefix}\r\n",
            " ".repeat(MAX_MCP_MESSAGE_BYTES - prefix.len())
        );
        let over_crlf = format!(
            "{}{prefix}\r\n",
            " ".repeat(MAX_MCP_MESSAGE_BYTES - prefix.len() + 1)
        );
        let combined = format!("{exact_crlf}{over_crlf}");
        let mut output = Vec::new();
        run_stdio_loop(
            &stdio_state,
            BufReader::new(combined.as_bytes()),
            &mut output,
        )
        .await
        .expect("stdio loop with CRLF boundary");
        let text = String::from_utf8(output).expect("utf8 output");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        let first: Value = serde_json::from_str(lines[0]).expect("line 1 JSON");
        assert_eq!(first["id"], json!(77));
        assert_complete_result_envelope(&first["result"], Some((300_000, "public")));
        let second: Value = serde_json::from_str(lines[1]).expect("line 2 JSON");
        assert_eq!(second["error"]["code"], json!(-32600));
        assert!(second.get("id").is_none());
    }
}
