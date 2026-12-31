// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded Server-Sent Events (SSE) stream bridge backed by shared `stratomicon-protocol` event DTOs.

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};

use axum::response::sse::Event;
use futures_core::Stream;
use stratomicon_core::{
    CoreApi, CoreEventEnvelope, EventReplay, EventSubscriptionId, LogLevel, LogSubsystem,
};
use stratomicon_protocol::{CoreBridge, CoreEventDto, CoreEventEnvelopeDto};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{broadcast, mpsc, watch};

/// Maximum concurrent offloaded background diagnostic log tasks permitted per server instance.
const MAX_INFLIGHT_ASYNC_LOGS: usize = 32;

/// Maximum buffered outbound SSE frames per connected HTTP client.
const SSE_CLIENT_CHANNEL_CAPACITY: usize = 128;

/// RAII guard releasing one bounded background async-log slot when the blocking task exits.
struct AsyncLogSlotGuard {
    inflight: Arc<AtomicUsize>,
}

impl Drop for AsyncLogSlotGuard {
    fn drop(&mut self) {
        self.inflight.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Offloads a lazy [`CoreBridge::log_event_lazy`] call onto Tokio's blocking pool with a bounded
/// in-flight task cap so async worker threads never block on `Mutex<CoreApi>`.
pub(crate) fn spawn_bridge_log_event_lazy<F>(
    bridge: &CoreBridge,
    inflight: &Arc<AtomicUsize>,
    level: LogLevel,
    subsystem: LogSubsystem,
    event: &'static str,
    message: Option<String>,
    build_fields: F,
) where
    F: FnOnce(&mut BTreeMap<String, String>) + Send + 'static,
{
    if !bridge.should_log_core(level) {
        return;
    }
    if inflight
        .try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
            (current < MAX_INFLIGHT_ASYNC_LOGS).then_some(current + 1)
        })
        .is_err()
    {
        return;
    }
    let slot = AsyncLogSlotGuard {
        inflight: Arc::clone(inflight),
    };
    let Ok(runtime_handle) = tokio::runtime::Handle::try_current() else {
        let _ = bridge.log_event_lazy(level, subsystem, event, message.as_deref(), build_fields);
        drop(slot);
        return;
    };
    let worker_bridge = bridge.clone();
    drop(runtime_handle.spawn_blocking(move || {
        let _slot = slot;
        let _ =
            worker_bridge.log_event_lazy(level, subsystem, event, message.as_deref(), build_fields);
    }));
}

/// Core event wrapper broadcast across SSE subscribers with lazy off-lock JSON serialization.
pub(crate) struct BroadcastCoreEvent {
    envelope: CoreEventEnvelope,
    serialized: OnceLock<Result<Arc<str>, String>>,
}

impl BroadcastCoreEvent {
    /// Captures one committed [`CoreEventEnvelope`] without serializing JSON while holding `CoreApi`.
    #[must_use]
    pub(crate) const fn new(envelope: CoreEventEnvelope) -> Self {
        Self {
            envelope,
            serialized: OnceLock::new(),
        }
    }

    /// Returns the static SSE event type name (`entity_created`, `vault_opened`, and so on).
    #[must_use]
    pub(crate) const fn event_type(&self) -> &'static str {
        self.envelope.event.event_type()
    }

    /// Returns the committed monotonic core event sequence number.
    #[must_use]
    pub(crate) const fn sequence(&self) -> u64 {
        self.envelope.seq
    }

    /// Returns the committed core vault epoch at the time this event fired.
    #[must_use]
    pub(crate) const fn vault_epoch(&self) -> u64 {
        self.envelope.vault_epoch
    }

    /// Lazily serializes the envelope JSON once off-lock and shares the result across consumers.
    fn serialized_json(&self) -> Option<&str> {
        self.serialized
            .get_or_init(|| {
                let envelope_dto = CoreEventEnvelopeDto::from(self.envelope.clone());
                serde_json::to_string(&envelope_dto)
                    .map(Arc::<str>::from)
                    .map_err(|error| error.to_string())
            })
            .as_deref()
            .ok()
    }

    /// Converts this broadcast event into an `axum` SSE [`Event`], serializing JSON lazily once.
    fn to_sse_event(&self) -> Option<Event> {
        let data = self.serialized_json()?;
        Some(
            Event::default()
                .id(self.sequence().to_string())
                .event(self.event_type())
                .data(data),
        )
    }
}

/// Initial state collected atomically before spawning an HTTP client's SSE bridge task.
pub(crate) struct EventStreamSetup {
    /// Optional core bridge used to emit lazy `server.sse.lagged` diagnostics on broadcast lag.
    pub bridge: Option<CoreBridge>,
    /// Live broadcast receiver registered before inspecting the core replay buffer.
    pub broadcast_receiver: broadcast::Receiver<Arc<BroadcastCoreEvent>>,
    /// Latest committed event sequence number at subscribe time.
    pub current_sequence: u64,
    /// Shared bounded counter capping concurrent offloaded async diagnostic log tasks.
    pub inflight_async_logs: Arc<AtomicUsize>,
    /// Shared atomic counter tracking the latest committed core event sequence.
    pub latest_sequence: Arc<AtomicU64>,
    /// Shared atomic counter tracking the latest committed core vault epoch.
    pub latest_vault_epoch: Arc<AtomicU64>,
    /// Optional replay result computed when the client supplied `Last-Event-ID` or `?since=`.
    pub replay: Option<EventReplay>,
    /// Shutdown signal terminating the stream immediately when the HTTP server stops.
    pub shutdown_receiver: watch::Receiver<bool>,
    /// Current core vault epoch counter at subscribe time.
    pub vault_epoch: u64,
}

/// RAII slot guard decrementing the active SSE connection counter when dropped.
pub(crate) struct SseConnectionGuard {
    active_connections: Arc<AtomicUsize>,
    released: bool,
}

impl SseConnectionGuard {
    /// Wraps an already-incremented connection counter so dropping releases the slot.
    #[must_use]
    pub(crate) const fn new(active_connections: Arc<AtomicUsize>) -> Self {
        Self {
            active_connections,
            released: false,
        }
    }

    /// Explicitly releases the acquired SSE connection slot at most once.
    pub(crate) fn release(&mut self) {
        if !self.released {
            self.released = true;
            self.active_connections.fetch_sub(1, Ordering::AcqRel);
        }
    }
}

impl Drop for SseConnectionGuard {
    fn drop(&mut self) {
        self.release();
    }
}

/// Bounded `futures_core::Stream` delivering SSE frames from a background Tokio bridge task.
pub(crate) struct SseEventStream {
    connection_guard: SseConnectionGuard,
    receiver: mpsc::Receiver<Event>,
}

impl SseEventStream {
    /// Spawns a bounded SSE bridge task that replays missed events and streams live broadcasts.
    #[must_use]
    pub(crate) fn spawn(setup: EventStreamSetup, connection_guard: SseConnectionGuard) -> Self {
        let (sender, receiver) = mpsc::channel(SSE_CLIENT_CHANNEL_CAPACITY);
        tokio::spawn(async move {
            run_sse_bridge(setup, sender).await;
        });
        Self {
            connection_guard,
            receiver,
        }
    }
}

impl Drop for SseEventStream {
    fn drop(&mut self) {
        self.connection_guard.release();
    }
}

impl Stream for SseEventStream {
    type Item = Result<Event, Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.receiver.poll_recv(context) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(event)) => Poll::Ready(Some(Ok(event))),
            Poll::Ready(None) => Poll::Ready(None),
        }
    }
}

/// Mutable cursor state maintained by one active SSE bridge task.
struct SseBridgeCursor {
    bridge: Option<CoreBridge>,
    inflight_async_logs: Arc<AtomicUsize>,
    last_sent_sequence: u64,
    last_vault_epoch: u64,
    latest_sequence: Arc<AtomicU64>,
    latest_vault_epoch: Arc<AtomicU64>,
}

/// Registers the server's lazy fan-out listener on an already-locked [`CoreApi`].
pub(crate) fn subscribe_core_event_bus(
    core: &mut CoreApi,
    event_broadcast: &broadcast::Sender<Arc<BroadcastCoreEvent>>,
    latest_event_sequence: &Arc<AtomicU64>,
    latest_vault_epoch: &Arc<AtomicU64>,
) -> Option<EventSubscriptionId> {
    let event_sender = event_broadcast.clone();
    let sequence_tracker = Arc::clone(latest_event_sequence);
    let epoch_tracker = Arc::clone(latest_vault_epoch);
    sequence_tracker.store(core.current_event_seq(), Ordering::Release);
    epoch_tracker.store(core.vault_epoch(), Ordering::Release);
    match core.subscribe_events(Arc::new(move |envelope| {
        if envelope.event.is_desktop_host_only() {
            return;
        }
        sequence_tracker.store(envelope.seq, Ordering::Release);
        epoch_tracker.store(envelope.vault_epoch, Ordering::Release);
        if event_sender.receiver_count() == 0 {
            return;
        }
        let _ = event_sender.send(Arc::new(BroadcastCoreEvent::new(envelope.clone())));
    })) {
        Ok(subscription_id) => Some(subscription_id),
        Err(error) => {
            eprintln!("[warn][transport] Failed to subscribe server to core event bus: {error}");
            None
        }
    }
}

/// Formats a synthetic `resync_required` SSE frame signaling that the client must refresh snapshots.
fn format_resync_sse_event(current_sequence: u64, vault_epoch: u64, reason: &str) -> Option<Event> {
    let envelope_dto = CoreEventEnvelopeDto {
        event: CoreEventDto::ResyncRequired {
            reason: reason.to_owned(),
        },
        seq: current_sequence,
        source: "core",
        vault_epoch,
    };
    let data = serde_json::to_string(&envelope_dto).ok()?;
    Some(
        Event::default()
            .id(current_sequence.to_string())
            .event("resync_required")
            .data(data),
    )
}

/// Processes one live broadcast receive result, returning `false` when the stream should end.
async fn handle_broadcast_outcome(
    outcome: Result<Arc<BroadcastCoreEvent>, RecvError>,
    cursor: &mut SseBridgeCursor,
    sender: &mpsc::Sender<Event>,
    shutdown_receiver: &mut watch::Receiver<bool>,
) -> bool {
    match outcome {
        Ok(broadcast_event) => {
            if broadcast_event.sequence() <= cursor.last_sent_sequence {
                return true;
            }
            cursor.last_sent_sequence = broadcast_event.sequence();
            cursor.last_vault_epoch = broadcast_event.vault_epoch();
            let Some(frame) = broadcast_event.to_sse_event() else {
                return true;
            };
            send_frame_or_shutdown(sender, shutdown_receiver, frame).await
        }
        Err(RecvError::Lagged(skipped)) => {
            let current_sequence = cursor
                .latest_sequence
                .load(Ordering::Acquire)
                .max(cursor.last_sent_sequence);
            let current_epoch = cursor
                .latest_vault_epoch
                .load(Ordering::Acquire)
                .max(cursor.last_vault_epoch);
            cursor.last_sent_sequence = current_sequence;
            cursor.last_vault_epoch = current_epoch;
            if let Some(bridge) = cursor.bridge.as_ref() {
                spawn_bridge_log_event_lazy(
                    bridge,
                    &cursor.inflight_async_logs,
                    LogLevel::Warn,
                    LogSubsystem::Transport,
                    "server.sse.lagged",
                    None,
                    move |fields| {
                        fields.insert("current_seq".to_owned(), current_sequence.to_string());
                        fields.insert("skipped".to_owned(), skipped.to_string());
                        fields.insert("vault_epoch".to_owned(), current_epoch.to_string());
                    },
                );
            }
            let Some(frame) =
                format_resync_sse_event(current_sequence, current_epoch, "stream_lagged")
            else {
                return true;
            };
            send_frame_or_shutdown(sender, shutdown_receiver, frame).await
        }
        Err(RecvError::Closed) => false,
    }
}

/// Delivers optional missed-event replay before switching to live broadcasts.
async fn replay_missed_events(
    replay: EventReplay,
    cursor: &mut SseBridgeCursor,
    sender: &mpsc::Sender<Event>,
    shutdown_receiver: &mut watch::Receiver<bool>,
) -> bool {
    match replay {
        EventReplay::Events(envelopes) => {
            for envelope in envelopes {
                if envelope.event.is_desktop_host_only() {
                    continue;
                }
                cursor.last_sent_sequence = envelope.seq;
                cursor.last_vault_epoch = envelope.vault_epoch;
                let Some(frame) = BroadcastCoreEvent::new(envelope).to_sse_event() else {
                    continue;
                };
                if !send_frame_or_shutdown(sender, shutdown_receiver, frame).await {
                    return false;
                }
            }
            true
        }
        EventReplay::ResyncRequired {
            current_seq: current_sequence,
            reason,
        } => {
            cursor.last_sent_sequence = current_sequence;
            let Some(frame) =
                format_resync_sse_event(current_sequence, cursor.last_vault_epoch, reason)
            else {
                return true;
            };
            send_frame_or_shutdown(sender, shutdown_receiver, frame).await
        }
    }
}

/// Drives replay delivery and live broadcast forwarding until client disconnect or server shutdown.
async fn run_sse_bridge(setup: EventStreamSetup, sender: mpsc::Sender<Event>) {
    let mut broadcast_receiver = setup.broadcast_receiver;
    let mut shutdown_receiver = setup.shutdown_receiver;
    let mut cursor = SseBridgeCursor {
        bridge: setup.bridge,
        inflight_async_logs: setup.inflight_async_logs,
        last_sent_sequence: setup.current_sequence,
        last_vault_epoch: setup.vault_epoch,
        latest_sequence: setup.latest_sequence,
        latest_vault_epoch: setup.latest_vault_epoch,
    };

    if *shutdown_receiver.borrow() || sender.is_closed() {
        return;
    }

    if let Some(replay) = setup.replay {
        if !replay_missed_events(replay, &mut cursor, &sender, &mut shutdown_receiver).await {
            return;
        }
    }

    loop {
        let outcome = tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown_receiver) => break,
            () = sender.closed() => break,
            received = broadcast_receiver.recv() => received,
        };
        if !handle_broadcast_outcome(outcome, &mut cursor, &sender, &mut shutdown_receiver).await {
            break;
        }
    }
}

/// Sends one SSE frame to the client channel unless shutdown triggers or the receiver closes.
async fn send_frame_or_shutdown(
    sender: &mpsc::Sender<Event>,
    shutdown_receiver: &mut watch::Receiver<bool>,
    frame: Event,
) -> bool {
    if *shutdown_receiver.borrow() {
        return false;
    }
    tokio::select! {
        biased;
        () = wait_for_shutdown(shutdown_receiver) => false,
        send_result = sender.send(frame) => send_result.is_ok(),
    }
}

/// Resolves as soon as the server shutdown watch channel becomes `true` or its sender drops.
async fn wait_for_shutdown(shutdown_receiver: &mut watch::Receiver<bool>) {
    if *shutdown_receiver.borrow() {
        return;
    }
    while shutdown_receiver.changed().await.is_ok() {
        if *shutdown_receiver.borrow() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    async fn sse_bridge_exits_and_drops_receivers_when_stream_dropped_while_idle() {
        let (broadcast_sender, broadcast_receiver) = broadcast::channel(16);
        let (shutdown_sender, shutdown_receiver) = watch::channel(false);
        let active_connections = Arc::new(AtomicUsize::new(1));
        let setup = EventStreamSetup {
            bridge: None,
            broadcast_receiver,
            current_sequence: 0,
            inflight_async_logs: Arc::new(AtomicUsize::new(0)),
            latest_sequence: Arc::new(AtomicU64::new(0)),
            latest_vault_epoch: Arc::new(AtomicU64::new(0)),
            replay: None,
            shutdown_receiver,
            vault_epoch: 0,
        };
        let stream = SseEventStream::spawn(
            setup,
            SseConnectionGuard::new(Arc::clone(&active_connections)),
        );

        assert_eq!(broadcast_sender.receiver_count(), 1);
        assert_eq!(shutdown_sender.receiver_count(), 1);

        drop(stream);
        assert_eq!(active_connections.load(Ordering::Acquire), 0);

        let cleaned_up = tokio::time::timeout(Duration::from_millis(250), async {
            while broadcast_sender.receiver_count() > 0 || shutdown_sender.receiver_count() > 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;

        assert!(
            cleaned_up.is_ok(),
            "SSE bridge task leaked receivers after idle client disconnect (broadcast={}, shutdown={})",
            broadcast_sender.receiver_count(),
            shutdown_sender.receiver_count()
        );
    }

    #[tokio::test]
    async fn sse_bridge_logs_transport_warn_when_broadcast_channel_lags() {
        use std::future::poll_fn;

        use serde_json::Value as JsonValue;
        use stratomicon_core::{MutationSource, RuntimeMode};
        use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Api);
        let logging_scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "logging".to_owned(),
        };
        let _ = bridge
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "enabled".to_owned(),
                scope: logging_scope.clone(),
                value: JsonValue::Bool(true),
            })
            .expect("enable logging");
        let _ = bridge
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "level".to_owned(),
                scope: logging_scope,
                value: JsonValue::String("warn".to_owned()),
            })
            .expect("set warn log level");

        let (broadcast_sender, broadcast_receiver) = broadcast::channel(2);
        let (_shutdown_sender, shutdown_receiver) = watch::channel(false);
        let active_connections = Arc::new(AtomicUsize::new(1));
        let latest_sequence = Arc::new(AtomicU64::new(5));
        let latest_vault_epoch = Arc::new(AtomicU64::new(2));

        // Overflow the 2-slot broadcast buffer before spawning the consumer so recv() returns Lagged.
        for sequence in 1..=5_u64 {
            let _ = broadcast_sender.send(Arc::new(BroadcastCoreEvent::new(CoreEventEnvelope {
                event: stratomicon_core::CoreEvent::PluginsChanged,
                seq: sequence,
                source: MutationSource::Api,
                vault_epoch: 2,
            })));
        }

        let mut stream = SseEventStream::spawn(
            EventStreamSetup {
                bridge: Some(bridge.clone()),
                broadcast_receiver,
                current_sequence: 0,
                inflight_async_logs: Arc::new(AtomicUsize::new(0)),
                latest_sequence,
                latest_vault_epoch,
                replay: None,
                shutdown_receiver,
                vault_epoch: 2,
            },
            SseConnectionGuard::new(active_connections),
        );

        let first_frame = tokio::time::timeout(
            Duration::from_secs(1),
            poll_fn(|context| Pin::new(&mut stream).poll_next(context)),
        )
        .await
        .expect("SSE lagged frame must arrive promptly");
        assert!(
            first_frame.is_some(),
            "lagged stream must emit resync frame"
        );

        let logged = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let logs = bridge.get_logs().expect("read logs");
                if logs.lines.iter().any(|entry| {
                    entry.event.as_deref() == Some("server.sse.lagged")
                        && entry.level == Some("warn")
                }) {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        assert!(
            logged.is_ok(),
            "lagged SSE stream must log warn server.sse.lagged asynchronously"
        );
    }

    #[test]
    fn broadcast_core_event_serializes_lazily_off_lock_with_exact_dto_parity() {
        use stratomicon_core::{CoreEvent, MutationSource};

        let envelope = CoreEventEnvelope {
            event: CoreEvent::EntityUpdated {
                block_count: Some(3),
                entity_directive: "document".to_owned(),
                entity_id: "4wElC0mE1a".to_owned(),
                modified: Some("2026-12-31T00:00:00Z".to_owned()),
                relative_path: "notes/Welcome.nom".to_owned(),
                revision: Some(
                    "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                        .to_owned(),
                ),
                title: "Welcome".to_owned(),
            },
            seq: 17,
            source: MutationSource::Api,
            vault_epoch: 4,
        };
        let expected_json = serde_json::to_string(&CoreEventEnvelopeDto::from(envelope.clone()))
            .expect("serialize expected DTO");

        let broadcast_event = BroadcastCoreEvent::new(envelope);
        assert!(
            broadcast_event.serialized.get().is_none(),
            "BroadcastCoreEvent::new must defer JSON serialization off the CoreApi mutex"
        );
        assert_eq!(broadcast_event.event_type(), "entity_updated");
        assert_eq!(broadcast_event.sequence(), 17);
        assert_eq!(broadcast_event.vault_epoch(), 4);

        let first_json = broadcast_event
            .serialized_json()
            .expect("lazy serialization must succeed");
        assert_eq!(first_json, expected_json);
        assert!(broadcast_event.serialized.get().is_some());

        let second_json = broadcast_event
            .serialized_json()
            .expect("subsequent consumer must reuse cached JSON");
        assert_eq!(first_json.as_ptr(), second_json.as_ptr());
        assert!(broadcast_event.to_sse_event().is_some());
    }
}
