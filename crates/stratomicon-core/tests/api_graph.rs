// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for entity-blind [`CoreApi::get_link_graph`] and [`CoreReadHandle::get_link_graph`]:
//! global vault graph, local `N`-hop neighborhood BFS, `block_count == 0` stubs, orphan filtering,
//! `inline` vs `field_ref` edge aggregation, self-link exclusion, broken link counts, `select_fields`
//! projection, truncation bounds, and error/degraded-index guards.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;

use stratomicon_core::{
    CoreApi, CoreError, IndexHealthStatus, LinkGraphDirection, LinkGraphRequest, RuntimeMode,
    SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions, MAX_GRAPH_HOPS,
    MAX_GRAPH_NODES, MAX_GRAPH_UNRESOLVED_LINKS,
};

use crate::common::{core_with_app_plugins, unique_temp_vault};

fn seed_graph_vault(vault_dir: &std::path::Path) -> std::io::Result<()> {
    fs::create_dir_all(vault_dir.join("projects"))?;
    fs::create_dir_all(vault_dir.join("archive"))?;
    fs::create_dir_all(vault_dir.join("templates"))?;

    // Template entity referenced via FieldRef (`template 8gRpHtPl01`).
    fs::write(
        vault_dir.join("templates/Spec.nom"),
        "NOM 1.0.0\n\ntemplate 8gRpHtPl01 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n    tags \"meta/template\"\n    text t1 2026-12-27T10:00:00Z {\n        body \"Spec blueprint\"\n    }\n}\n",
    )?;

    // Hub A -> links twice inline to B, once inline to Stub S, once self-link to A:b1, once broken link, and FieldRef to Template.
    fs::write(
        vault_dir.join("projects/HubA.nom"),
        "NOM 1.0.0\n\ndocument 4gRpHa0001 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n    template 8gRpHtPl01\n    tags \"project/alpha\" \"core\"\n    text b1 2026-12-27T10:00:00Z {\n        body \"See [[4gRpHb0002]] and again [[4gRpHb0002|B]] and stub [[4gRpHs0004]] and self [[4gRpHa0001:b1]] and missing [[9zZzZz9999]]\"\n    }\n}\n",
    )?;

    // Node B -> links to C (2 hops from A) and back to A.
    fs::write(
        vault_dir.join("projects/NodeB.nom"),
        "NOM 1.0.0\n\ndocument 4gRpHb0002 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n    tags \"project/alpha\"\n    text b1 2026-12-27T10:00:00Z {\n        body \"Links to [[4gRpHc0003]] and back to [[4gRpHa0001]]\"\n    }\n}\n",
    )?;

    // Node C -> links to D (3 hops from A).
    fs::write(
        vault_dir.join("archive/NodeC.nom"),
        "NOM 1.0.0\n\ndocument 4gRpHc0003 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n    tags \"archive\"\n    text b1 2026-12-27T10:00:00Z {\n        body \"Forward to [[4gRpHd0006]]\"\n    }\n}\n",
    )?;

    // Node D (3 hops from A).
    fs::write(
        vault_dir.join("archive/NodeD.nom"),
        "NOM 1.0.0\n\ndocument 4gRpHd0006 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n    text b1 2026-12-27T10:00:00Z {\n        body \"Leaf node\"\n    }\n}\n",
    )?;

    // Stub S (block_count == 0, linked from HubA).
    fs::write(
        vault_dir.join("FutureTopic.nom"),
        "NOM 1.0.0\n\ndocument 4gRpHs0004 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n    tags \"planned\"\n}\n",
    )?;

    // Populated orphan O (self-link + broken link only -> still zero inter-document resolved links).
    fs::write(
        vault_dir.join("OrphanNote.nom"),
        "NOM 1.0.0\n\ndocument 4gRpHo0005 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n    tags \"solo\"\n    text b1 2026-12-27T10:00:00Z {\n        body \"Self [[4gRpHo0005:b1]] and missing [[9mIsSiNg01]]\"\n    }\n}\n",
    )?;

    // Orphan stub OS (block_count == 0 AND 0 links).
    fs::write(
        vault_dir.join("EmptyOrphan.nom"),
        "NOM 1.0.0\n\ndocument 4gRpHo0007 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n}\n",
    )?;
    Ok(())
}

#[test]
fn global_link_graph_returns_nodes_stubs_orphans_weighted_edges_and_select_fields() {
    let vault_dir = unique_temp_vault("graph-global");
    seed_graph_vault(&vault_dir).expect("seed graph vault");

    let mut core = core_with_app_plugins();
    core.open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open graph test vault");

    let graph = core
        .get_link_graph(&LinkGraphRequest {
            select_fields: Some(vec!["tags".to_owned()]),
            ..LinkGraphRequest::default()
        })
        .expect("global link graph must succeed");

    assert_eq!(graph.center_entity_id, None);
    assert_eq!(graph.direction, None);
    assert_eq!(graph.max_hops, None);
    assert_eq!(graph.index_status, IndexHealthStatus::Current);
    assert_eq!(graph.total_entity_count, 8);
    assert_eq!(graph.nodes.len(), 8);
    assert!(!graph.truncated);
    assert_eq!(
        graph.unresolved_link_count, 2,
        "broken links from HubA and OrphanNote must be counted accurately"
    );
    assert_eq!(
        graph.unresolved_links.len(),
        2,
        "global graph must expose bounded unresolved link details"
    );
    assert!(
        graph
            .unresolved_links
            .iter()
            .any(|entry| entry.source_id == "4gRpHa0001"
                && entry.target_entity_id == "9zZzZz9999"
                && entry.count == 1
                && entry.has_inline
                && !entry.has_field_ref),
        "unresolved_links must contain HubA -> 9zZzZz9999"
    );
    assert!(
        graph
            .unresolved_links
            .iter()
            .any(|entry| entry.source_id == "4gRpHo0005"
                && entry.target_entity_id == "9mIsSiNg01"
                && entry.count == 1
                && entry.has_inline),
        "unresolved_links must contain OrphanNote -> 9mIsSiNg01"
    );

    let nodes_by_id: HashMap<&str, _> = graph
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();

    // Verify HubA: 1 block, 1 incoming (from B), 4 outgoing resolved inter-doc (2x B, 1x StubS, 1x Template).
    let hub_a = nodes_by_id["4gRpHa0001"];
    assert_eq!(hub_a.block_count, 1);
    assert_eq!(hub_a.incoming_link_count, 1);
    assert_eq!(hub_a.outgoing_link_count, 4);
    assert_eq!(hub_a.modified, "2026-12-27T10:00:00Z");
    assert_eq!(hub_a.validation_error_count, 0);
    assert_eq!(hub_a.validation_warning_count, 0);
    assert_eq!(hub_a.hop_distance, None);
    assert_eq!(
        hub_a.fields.len(),
        1,
        "select_fields=[\"tags\"] must project only tags (excluding doc_spec and template)"
    );
    assert_eq!(hub_a.fields[0].name, "tags");

    // Verify StubS: block_count == 0, incoming == 1, outgoing == 0.
    let stub = nodes_by_id["4gRpHs0004"];
    assert_eq!(stub.block_count, 0);
    assert_eq!(stub.incoming_link_count, 1);
    assert_eq!(stub.outgoing_link_count, 0);

    // Verify OrphanNote: self-link and broken link do not count as resolved inter-doc links.
    let orphan = nodes_by_id["4gRpHo0005"];
    assert_eq!(orphan.block_count, 1);
    assert_eq!(orphan.incoming_link_count, 0);
    assert_eq!(orphan.outgoing_link_count, 0);

    // Verify EmptyOrphan: both stub (block_count == 0) and orphan (0 links).
    let orphan_stub = nodes_by_id["4gRpHo0007"];
    assert_eq!(orphan_stub.block_count, 0);
    assert_eq!(orphan_stub.incoming_link_count, 0);
    assert_eq!(orphan_stub.outgoing_link_count, 0);

    // Verify deduplicated edges: HubA->NodeB has weight 2 (inline only); HubA->Template has field_ref only.
    assert!(
        graph
            .edges
            .iter()
            .all(|edge| edge.source_id != edge.target_id),
        "inter-document link graph must exclude self-links"
    );
    let a_to_b = graph
        .edges
        .iter()
        .find(|edge| edge.source_id == "4gRpHa0001" && edge.target_id == "4gRpHb0002")
        .expect("HubA -> NodeB edge must exist");
    assert_eq!(a_to_b.weight, 2);
    assert!(a_to_b.has_inline);
    assert!(!a_to_b.has_field_ref);

    let a_to_tpl = graph
        .edges
        .iter()
        .find(|edge| edge.source_id == "4gRpHa0001" && edge.target_id == "8gRpHtPl01")
        .expect("HubA -> Template FieldRef edge must exist");
    assert_eq!(a_to_tpl.weight, 1);
    assert!(!a_to_tpl.has_inline);
    assert!(a_to_tpl.has_field_ref);

    // Verify include_orphans = false excludes both OrphanNote and EmptyOrphan.
    let no_orphans = core
        .get_link_graph(&LinkGraphRequest {
            include_orphans: Some(false),
            select_fields: Some(Vec::new()),
            ..LinkGraphRequest::default()
        })
        .expect("global graph without orphans must succeed");
    assert_eq!(no_orphans.nodes.len(), 6);
    assert!(
        no_orphans
            .nodes
            .iter()
            .all(|node| node.id != "4gRpHo0005" && node.id != "4gRpHo0007"),
        "include_orphans=false must exclude zero-degree nodes"
    );
    assert!(
        no_orphans.nodes.iter().all(|node| node.fields.is_empty()),
        "select_fields=[] must return zero fields per node"
    );

    // Parallel WAL CoreReadHandle must return identical snapshot without writer lock.
    let read_handle = core.read_handle();
    let parallel_graph = read_handle
        .get_link_graph(&LinkGraphRequest {
            select_fields: Some(vec!["tags".to_owned()]),
            ..LinkGraphRequest::default()
        })
        .expect("parallel read_handle get_link_graph must succeed");
    assert_eq!(parallel_graph, graph);

    let _ = fs::remove_dir_all(vault_dir);
}

#[test]
fn local_nhop_link_graph_computes_exact_hop_distances_and_truncation() {
    let vault_dir = unique_temp_vault("graph-local-nhop");
    seed_graph_vault(&vault_dir).expect("seed graph vault");

    let mut core = core_with_app_plugins();
    core.open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open graph test vault");

    // 1-hop around HubA: HubA (0), NodeB (1), StubS (1), Template (1). NodeC (2) excluded.
    let hop1 = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4gRpHa0001".to_owned()),
            max_hops: Some(1),
            ..LinkGraphRequest::default()
        })
        .expect("1-hop local graph must succeed");
    assert_eq!(hop1.center_entity_id.as_deref(), Some("4gRpHa0001"));
    assert_eq!(hop1.direction, Some(LinkGraphDirection::Both));
    assert_eq!(hop1.max_hops, Some(1));
    assert!(!hop1.truncated);
    assert_eq!(
        hop1.unresolved_links.len(),
        1,
        "local graph unresolved_links must scope strictly to returned local nodes"
    );
    assert_eq!(hop1.unresolved_links[0].source_id, "4gRpHa0001");
    assert_eq!(hop1.unresolved_links[0].target_entity_id, "9zZzZz9999");
    let hop1_dist: HashMap<&str, Option<usize>> = hop1
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node.hop_distance))
        .collect();
    assert_eq!(hop1_dist.len(), 4);
    assert_eq!(hop1_dist.get("4gRpHa0001"), Some(&Some(0)));
    assert_eq!(hop1_dist.get("4gRpHb0002"), Some(&Some(1)));
    assert_eq!(hop1_dist.get("4gRpHs0004"), Some(&Some(1)));
    assert_eq!(hop1_dist.get("8gRpHtPl01"), Some(&Some(1)));
    assert!(!hop1_dist.contains_key("4gRpHc0003"));

    // 2-hop around HubA includes NodeC at hop 2, excludes NodeD at hop 3.
    let hop2 = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4gRpHa0001".to_owned()),
            max_hops: Some(2),
            ..LinkGraphRequest::default()
        })
        .expect("2-hop local graph must succeed");
    let hop2_dist: HashMap<&str, Option<usize>> = hop2
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node.hop_distance))
        .collect();
    assert_eq!(hop2_dist.len(), 5);
    assert_eq!(hop2_dist.get("4gRpHc0003"), Some(&Some(2)));
    assert!(!hop2_dist.contains_key("4gRpHd0006"));

    // 3-hop around HubA reaches NodeD at hop 3, still excludes orphans.
    let hop3 = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4gRpHa0001".to_owned()),
            max_hops: Some(3),
            ..LinkGraphRequest::default()
        })
        .expect("3-hop local graph must succeed");
    let hop3_dist: HashMap<&str, Option<usize>> = hop3
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node.hop_distance))
        .collect();
    assert_eq!(hop3_dist.len(), 6);
    assert_eq!(hop3_dist.get("4gRpHd0006"), Some(&Some(3)));
    assert!(!hop3_dist.contains_key("4gRpHo0005"));

    // Undirected BFS from leaf NodeD (which has only an incoming link from NodeC) walks backwards!
    let reverse_hop2 = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4gRpHd0006".to_owned()),
            max_hops: Some(2),
            ..LinkGraphRequest::default()
        })
        .expect("undirected local BFS from incoming-only leaf must succeed");
    let rev_dist: HashMap<&str, Option<usize>> = reverse_hop2
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node.hop_distance))
        .collect();
    assert_eq!(rev_dist.get("4gRpHd0006"), Some(&Some(0)));
    assert_eq!(rev_dist.get("4gRpHc0003"), Some(&Some(1)));
    assert_eq!(rev_dist.get("4gRpHb0002"), Some(&Some(2)));

    // Local graph centered on an orphan returns just the orphan at hop 0 with 0 edges.
    let orphan_local = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4gRpHo0005".to_owned()),
            max_hops: Some(2),
            ..LinkGraphRequest::default()
        })
        .expect("local graph centered on orphan must succeed");
    assert_eq!(orphan_local.nodes.len(), 1);
    assert_eq!(orphan_local.nodes[0].id, "4gRpHo0005");
    assert_eq!(orphan_local.nodes[0].hop_distance, Some(0));
    assert_eq!(orphan_local.edges, Vec::new());

    // Bounded max_nodes truncation reports truncated = true cleanly.
    let capped_global = core
        .get_link_graph(&LinkGraphRequest {
            max_nodes: Some(3),
            ..LinkGraphRequest::default()
        })
        .expect("max_nodes capped global graph must succeed");
    assert_eq!(capped_global.nodes.len(), 3);
    assert!(capped_global.truncated);
    assert!(
        capped_global.edges.iter().all(|edge| {
            capped_global.nodes.iter().any(|n| n.id == edge.source_id)
                && capped_global.nodes.iter().any(|n| n.id == edge.target_id)
        }),
        "all returned edges must connect returned nodes"
    );

    // Exact boundary truncation: 1-hop around HubA has 4 nodes, 2-hop has NodeC (5th node),
    // so max_nodes=4 with max_hops=2 must accurately report truncated = true.
    let exact_boundary = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4gRpHa0001".to_owned()),
            max_hops: Some(2),
            max_nodes: Some(4),
            ..LinkGraphRequest::default()
        })
        .expect("exact-boundary local graph must succeed");
    assert_eq!(exact_boundary.nodes.len(), 4);
    assert!(
        exact_boundary.truncated,
        "local BFS reaching max_nodes exactly at hop k < max_hops must detect reachable hop k+1 neighbors"
    );

    let _ = fs::remove_dir_all(vault_dir);
}

#[test]
fn link_graph_validates_errors_bounds_and_vault_state() {
    let closed_core = CoreApi::new(RuntimeMode::LocalVault);
    assert!(matches!(
        closed_core.get_link_graph(&LinkGraphRequest::default()),
        Err(CoreError::VaultNotOpen)
    ));

    let vault_dir = unique_temp_vault("graph-errors");
    seed_graph_vault(&vault_dir).expect("seed graph vault");
    let mut core = core_with_app_plugins();
    core.open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open graph test vault");

    assert!(matches!(
        core.get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("not-valid-id!".to_owned()),
            ..LinkGraphRequest::default()
        }),
        Err(CoreError::InvalidIdentifier)
    ));
    assert!(matches!(
        core.get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("9mIsSiNg99".to_owned()),
            ..LinkGraphRequest::default()
        }),
        Err(CoreError::EntityNotFound)
    ));
    assert!(matches!(
        core.get_link_graph(&LinkGraphRequest {
            max_hops: Some(0),
            ..LinkGraphRequest::default()
        }),
        Err(CoreError::InvalidQuery { .. })
    ));
    assert!(matches!(
        core.get_link_graph(&LinkGraphRequest {
            max_hops: Some(MAX_GRAPH_HOPS + 1),
            ..LinkGraphRequest::default()
        }),
        Err(CoreError::InvalidQuery { .. })
    ));
    assert!(matches!(
        core.get_link_graph(&LinkGraphRequest {
            max_nodes: Some(0),
            ..LinkGraphRequest::default()
        }),
        Err(CoreError::InvalidQuery { .. })
    ));
    assert!(matches!(
        core.get_link_graph(&LinkGraphRequest {
            max_nodes: Some(MAX_GRAPH_NODES + 1),
            ..LinkGraphRequest::default()
        }),
        Err(CoreError::InvalidQuery { .. })
    ));
    assert!(matches!(
        core.get_link_graph(&LinkGraphRequest {
            select_fields: Some(vec!["invalid field!".to_owned()]),
            ..LinkGraphRequest::default()
        }),
        Err(CoreError::InvalidQuery { .. })
    ));

    // Rebuilding index health must fail closed with IndexDegraded.
    let _prepared = core
        .begin_index_rebuild()
        .expect("begin index rebuild must succeed");
    assert!(matches!(
        core.get_link_graph(&LinkGraphRequest::default()),
        Err(CoreError::IndexDegraded)
    ));
    assert!(matches!(
        core.read_handle()
            .get_link_graph(&LinkGraphRequest::default()),
        Err(CoreError::IndexDegraded)
    ));

    let _ = fs::remove_dir_all(vault_dir);
}

#[test]
fn link_graph_preserves_exact_counts_across_chunk_boundaries_and_modes() {
    let vault_dir = unique_temp_vault("graph-chunk-parity");
    fs::create_dir_all(vault_dir.join("spokes")).expect("create spokes dir");

    // Hub links to 215 spokes (exceeds GRAPH_SQL_CHUNK_SIZE = 200), includes one self-link and one broken link.
    let mut hub_body = String::from("Self [[4hUbChNk00:b1]] and broken [[9bRkChNk00]]");
    for index in 0..215_u32 {
        let spoke_id = format!("4sPk{index:06}");
        hub_body.push_str(" [[");
        hub_body.push_str(&spoke_id);
        hub_body.push_str("]]");

        // Every 5th spoke links back to the hub twice (testing mutual weight + incoming count aggregation).
        let spoke_links = if index % 5 == 0 {
            format!("Back [[4hUbChNk00]] and [[4hUbChNk00|again]] self [[{spoke_id}:b1]]")
        } else {
            format!("Leaf self [[{spoke_id}:b1]]")
        };
        let spoke_nom = format!(
            "NOM 1.0.0\n\ndocument {spoke_id} 2026-12-27T10:00:00Z {{\n    doc_spec 0.1.0\n    text b1 2026-12-27T10:00:00Z {{\n        body \"{spoke_links}\"\n    }}\n}}\n"
        );
        fs::write(
            vault_dir.join(format!("spokes/Spoke{index:03}.nom")),
            spoke_nom,
        )
        .expect("write spoke");
    }

    let hub_nom = format!(
        "NOM 1.0.0\n\ndocument 4hUbChNk00 2026-12-27T10:00:00Z {{\n    doc_spec 0.1.0\n    text b1 2026-12-27T10:00:00Z {{\n        body \"{hub_body}\"\n    }}\n}}\n"
    );
    fs::write(vault_dir.join("Hub.nom"), hub_nom).expect("write hub");

    // Add 2 orphans (one with a broken link).
    fs::write(
        vault_dir.join("OrphanA.nom"),
        "NOM 1.0.0\n\ndocument 4oRpChNk01 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n    text b1 2026-12-27T10:00:00Z {\n        body \"Broken [[9bRkChNk01]]\"\n    }\n}\n",
    )
    .expect("write orphan A");
    fs::write(
        vault_dir.join("OrphanB.nom"),
        "NOM 1.0.0\n\ndocument 4oRpChNk02 2026-12-27T10:00:00Z {\n    doc_spec 0.1.0\n}\n",
    )
    .expect("write orphan B");

    let mut core = core_with_app_plugins();
    core.open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open chunk parity vault");

    // 215 spokes + 1 hub + 2 orphans = 218 entities.
    // Distinct resolved inter-doc edges: 215 (hub -> spoke) + 43 (every 5th spoke -> hub) = 258.
    let global_full = core
        .get_link_graph(&LinkGraphRequest {
            include_orphans: Some(true),
            ..LinkGraphRequest::default()
        })
        .expect("global full graph");
    assert_eq!(global_full.total_entity_count, 218);
    assert_eq!(global_full.nodes.len(), 218);
    assert_eq!(global_full.total_edge_count, 258);
    assert_eq!(global_full.edges.len(), 258);
    assert_eq!(global_full.unresolved_link_count, 2);
    assert!(!global_full.truncated);

    // Local 1-hop around hub spans 216 nodes (crosses GRAPH_SQL_CHUNK_SIZE = 200).
    let local_hub = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4hUbChNk00".to_owned()),
            max_hops: Some(1),
            ..LinkGraphRequest::default()
        })
        .expect("local hub graph");
    assert_eq!(local_hub.nodes.len(), 216);
    assert_eq!(local_hub.total_entity_count, 218);
    assert_eq!(local_hub.total_edge_count, 258);
    assert_eq!(local_hub.unresolved_link_count, 2);
    assert!(!local_hub.truncated);

    let local_by_id: HashMap<&str, _> = local_hub
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let hub_local = local_by_id["4hUbChNk00"];
    assert_eq!(hub_local.outgoing_link_count, 215);
    assert_eq!(hub_local.incoming_link_count, 43 * 2);

    // Verify a spoke beyond index 200 (in the second SQL chunk) has exact counts.
    let spoke_205 = local_by_id["4sPk000205"];
    assert_eq!(spoke_205.incoming_link_count, 1);
    assert_eq!(spoke_205.outgoing_link_count, 2);
    let spoke_206 = local_by_id["4sPk000206"];
    assert_eq!(spoke_206.incoming_link_count, 1);
    assert_eq!(spoke_206.outgoing_link_count, 0);

    // Truncated global query and no-orphan global query still report exact full-vault totals.
    let global_capped = core
        .get_link_graph(&LinkGraphRequest {
            include_orphans: Some(true),
            max_nodes: Some(50),
            ..LinkGraphRequest::default()
        })
        .expect("capped global graph");
    assert_eq!(global_capped.nodes.len(), 50);
    assert!(global_capped.truncated);
    assert_eq!(global_capped.total_entity_count, 218);
    assert_eq!(global_capped.total_edge_count, 258);
    assert_eq!(global_capped.unresolved_link_count, 2);

    let global_no_orphans = core
        .get_link_graph(&LinkGraphRequest {
            include_orphans: Some(false),
            ..LinkGraphRequest::default()
        })
        .expect("global no orphans graph");
    assert_eq!(global_no_orphans.nodes.len(), 216);
    assert_eq!(global_no_orphans.total_edge_count, 258);
    assert_eq!(global_no_orphans.unresolved_link_count, 2);

    // Parallel read handle returns identical local graph snapshot.
    let parallel_local = core
        .read_handle()
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4hUbChNk00".to_owned()),
            max_hops: Some(1),
            ..LinkGraphRequest::default()
        })
        .expect("parallel local hub graph");
    assert_eq!(parallel_local, local_hub);

    let _ = fs::remove_dir_all(vault_dir);
}

#[test]
fn local_link_graph_respects_direction_and_projects_validation_counts_and_unresolved_bounds() {
    let vault_dir = unique_temp_vault("graph-direction-signals");
    seed_graph_vault(&vault_dir).expect("seed graph vault");

    // Add a document with a Layer 2 validation error (invalid heading level) and modified timestamp.
    fs::write(
        vault_dir.join("InvalidDoc.nom"),
        "NOM 1.0.0\n\ndocument 4iNvAlId01 2026-12-29T18:30:00Z {\n    doc_spec 0.1.0\n    heading h1 2026-12-29T18:30:00Z {\n        level 99\n        text \"Out of range\"\n    }\n}\n",
    )
    .expect("write invalid doc");

    let mut core = core_with_app_plugins();
    core.open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open direction signals vault");

    // Global graph projects modified timestamp and validation counts onto LinkGraphNode.
    let global = core
        .get_link_graph(&LinkGraphRequest::default())
        .expect("global graph");
    let invalid_node = global
        .nodes
        .iter()
        .find(|node| node.id == "4iNvAlId01")
        .expect("invalid doc node present");
    assert_eq!(invalid_node.modified, "2026-12-29T18:30:00Z");
    assert!(
        invalid_node.validation_error_count >= 1,
        "validation error count must be projected onto LinkGraphNode"
    );

    // Outgoing-only from leaf NodeD returns strictly NodeD (no outgoing links).
    let d_outgoing = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4gRpHd0006".to_owned()),
            direction: Some(LinkGraphDirection::Outgoing),
            max_hops: Some(3),
            ..LinkGraphRequest::default()
        })
        .expect("outgoing local graph from leaf");
    assert_eq!(d_outgoing.direction, Some(LinkGraphDirection::Outgoing));
    assert_eq!(d_outgoing.nodes.len(), 1);
    assert_eq!(d_outgoing.nodes[0].id, "4gRpHd0006");

    // Incoming-only from leaf NodeD walks backwards: D(0) <- C(1) <- B(2) <- HubA(3).
    let d_incoming = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4gRpHd0006".to_owned()),
            direction: Some(LinkGraphDirection::Incoming),
            max_hops: Some(3),
            ..LinkGraphRequest::default()
        })
        .expect("incoming local graph from leaf");
    assert_eq!(d_incoming.direction, Some(LinkGraphDirection::Incoming));
    let incoming_dist: HashMap<&str, Option<usize>> = d_incoming
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node.hop_distance))
        .collect();
    assert_eq!(incoming_dist.get("4gRpHd0006"), Some(&Some(0)));
    assert_eq!(incoming_dist.get("4gRpHc0003"), Some(&Some(1)));
    assert_eq!(incoming_dist.get("4gRpHb0002"), Some(&Some(2)));
    assert_eq!(incoming_dist.get("4gRpHa0001"), Some(&Some(3)));
    assert!(
        !incoming_dist.contains_key("4gRpHs0004"),
        "incoming-only BFS from NodeD must not follow HubA's outgoing edge to StubS"
    );

    // Outgoing-only from StubS returns only StubS (HubA links into StubS, not out of it).
    let stub_outgoing = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4gRpHs0004".to_owned()),
            direction: Some(LinkGraphDirection::Outgoing),
            max_hops: Some(2),
            ..LinkGraphRequest::default()
        })
        .expect("outgoing local graph from stub");
    assert_eq!(stub_outgoing.nodes.len(), 1);
    assert_eq!(stub_outgoing.nodes[0].id, "4gRpHs0004");

    // Unresolved links are capped at MAX_GRAPH_UNRESOLVED_LINKS.
    let mut broken_body = String::new();
    for index in 0..(MAX_GRAPH_UNRESOLVED_LINKS + 25) {
        let _ = write!(broken_body, " [[9mIs{index:06}]]");
    }
    fs::write(
        vault_dir.join("ManyBroken.nom"),
        format!(
            "NOM 1.0.0\n\ndocument 4mAnYbRk01 2026-12-29T19:00:00Z {{\n    doc_spec 0.1.0\n    text b1 2026-12-29T19:00:00Z {{\n        body \"{broken_body}\"\n    }}\n}}\n"
        ),
    )
    .expect("write many broken links doc");
    core.rebuild_index().expect("rebuild index");
    let capped_broken = core
        .get_link_graph(&LinkGraphRequest::default())
        .expect("global graph with many broken links");
    assert_eq!(
        capped_broken.unresolved_links.len(),
        MAX_GRAPH_UNRESOLVED_LINKS
    );
    assert!(capped_broken.unresolved_link_count >= MAX_GRAPH_UNRESOLVED_LINKS + 25);

    // Local mode unresolved links are also strictly bounded to MAX_GRAPH_UNRESOLVED_LINKS.
    let local_capped_broken = core
        .get_link_graph(&LinkGraphRequest {
            center_entity_id: Some("4mAnYbRk01".to_owned()),
            max_hops: Some(1),
            ..LinkGraphRequest::default()
        })
        .expect("local graph with many broken links");
    assert_eq!(
        local_capped_broken.unresolved_links.len(),
        MAX_GRAPH_UNRESOLVED_LINKS
    );

    // Excluded paths must never leak into nodes, edges, or unresolved_links sources.
    fs::create_dir_all(vault_dir.join("private")).expect("create private dir");
    fs::write(
        vault_dir.join("private/Secret.nom"),
        "NOM 1.0.0\n\ndocument 4sEcReT001 2026-12-29T19:00:00Z {\n    doc_spec 0.1.0\n    text b1 2026-12-29T19:00:00Z {\n        body \"Links to [[4gRpHa0001]] and missing [[9sEcBrK001]]\"\n    }\n}\n",
    )
    .expect("write excluded doc");
    core.settings_set(
        &SettingsScope::global("core").expect("valid core scope"),
        "excluded_paths",
        SettingsValue::StringList(vec!["private/".to_owned()]),
        SettingsWriteOptions::new(SettingsBucket::VaultShared),
    )
    .expect("set excluded_paths");
    core.rebuild_index().expect("rebuild index with exclusions");
    let after_exclude = core
        .get_link_graph(&LinkGraphRequest::default())
        .expect("graph after exclusions");
    assert!(
        after_exclude
            .nodes
            .iter()
            .all(|node| node.id != "4sEcReT001"),
        "excluded entities must never appear in graph nodes"
    );
    assert!(
        after_exclude
            .unresolved_links
            .iter()
            .all(|entry| entry.source_id != "4sEcReT001" && entry.target_entity_id != "9sEcBrK001"),
        "excluded entity links must never appear in unresolved_links"
    );

    let _ = fs::remove_dir_all(vault_dir);
}
