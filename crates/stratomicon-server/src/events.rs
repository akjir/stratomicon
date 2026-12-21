// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded Server-Sent Events (SSE) stream bridge backed by shared `stratomicon-protocol` event DTOs.

use std::convert::Infallible;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use axum::response::sse::Event;
use futures_core::Stream;
use stratomicon_core::{CoreApi, CoreEventEnvelope, EventReplay, EventSubscriptionId};
use stratomicon_protocol::{CoreEventDto, CoreEventEnvelopeDto};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{broadcast, mpsc, watch};

/// Maximum buffered outbound SSE frames per connected HTTP client.
const SSE_CLIENT_CHANNEL_CAPACITY: usize = 128;

/// Initial state collected atomically before spawning an HTTP client's SSE bridge task.
pub(crate) struct EventStreamSetup {
    /// Live broadcast receiver registered before inspecting the core replay buffer.
    pub broadcast_receiver: broadcast::Receiver<Arc<PreparedSseEvent>>,
    /// Latest committed event sequence number at subscribe time.
    pub current_sequence: u64,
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

/// Pre-serialized SSE frame shared across all active subscribers to avoid per-client JSON encoding.
pub(crate) struct PreparedSseEvent {
    /// Canonical JSON payload serialized once per committed core event.
    pub data: Arc<str>,
    /// Static SSE event type name (`entity_created`, `vault_opened`, and so on).
    pub event_type: &'static str,
    /// Committed monotonic core event sequence number.
    pub sequence: u64,
    /// Committed core vault epoch at the time this event fired.
    pub vault_epoch: u64,
}

impl PreparedSseEvent {
    /// Serializes one committed [`CoreEventEnvelope`] once for shared broadcast fan-out.
    #[must_use]
    pub(crate) fn from_envelope(envelope: CoreEventEnvelope) -> Option<Self> {
        let event_type = envelope.event.event_type();
        let sequence = envelope.seq;
        let vault_epoch = envelope.vault_epoch;
        let envelope_dto = CoreEventEnvelopeDto::from(envelope);
        let serialized = serde_json::to_string(&envelope_dto).ok()?;
        Some(Self {
            data: Arc::from(serialized),
            event_type,
            sequence,
            vault_epoch,
        })
    }

    /// Converts this pre-serialized payload into an `axum` SSE [`Event`].
    fn to_sse_event(&self) -> Event {
        Event::default()
            .id(self.sequence.to_string())
            .event(self.event_type)
            .data(self.data.as_ref())
    }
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
    last_sent_sequence: u64,
    last_vault_epoch: u64,
    latest_sequence: Arc<AtomicU64>,
    latest_vault_epoch: Arc<AtomicU64>,
}

/// Registers the server's pre-serializing fan-out listener on the managed [`CoreApi`] event bus.
pub(crate) fn subscribe_core_event_bus(
    core: &Arc<Mutex<CoreApi>>,
    event_broadcast: &broadcast::Sender<Arc<PreparedSseEvent>>,
    latest_event_sequence: &Arc<AtomicU64>,
    latest_vault_epoch: &Arc<AtomicU64>,
) -> Option<EventSubscriptionId> {
    let event_sender = event_broadcast.clone();
    let sequence_tracker = Arc::clone(latest_event_sequence);
    let epoch_tracker = Arc::clone(latest_vault_epoch);
    let subscription_result = core.lock().map(|mut guard| {
        sequence_tracker.store(guard.current_event_seq(), Ordering::Release);
        epoch_tracker.store(guard.vault_epoch(), Ordering::Release);
        guard.subscribe_events(Arc::new(move |envelope| {
            sequence_tracker.store(envelope.seq, Ordering::Release);
            epoch_tracker.store(envelope.vault_epoch, Ordering::Release);
            if event_sender.receiver_count() == 0 {
                return;
            }
            if let Some(prepared) = PreparedSseEvent::from_envelope(envelope.clone()) {
                let _ = event_sender.send(Arc::new(prepared));
            }
        }))
    });

    match subscription_result {
        Ok(Ok(subscription_id)) => Some(subscription_id),
        Ok(Err(error)) => {
            eprintln!("[warn][transport] Failed to subscribe server to core event bus: {error}");
            None
        }
        Err(_) => {
            eprintln!("[warn][transport] Failed to lock core while subscribing to core event bus.");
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
    outcome: Result<Arc<PreparedSseEvent>, RecvError>,
    cursor: &mut SseBridgeCursor,
    sender: &mpsc::Sender<Event>,
    shutdown_receiver: &mut watch::Receiver<bool>,
) -> bool {
    match outcome {
        Ok(prepared) => {
            if prepared.sequence <= cursor.last_sent_sequence {
                return true;
            }
            cursor.last_sent_sequence = prepared.sequence;
            cursor.last_vault_epoch = prepared.vault_epoch;
            send_frame_or_shutdown(sender, shutdown_receiver, prepared.to_sse_event()).await
        }
        Err(RecvError::Lagged(_)) => {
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
                cursor.last_sent_sequence = envelope.seq;
                cursor.last_vault_epoch = envelope.vault_epoch;
                let Some(prepared) = PreparedSseEvent::from_envelope(envelope) else {
                    continue;
                };
                if !send_frame_or_shutdown(sender, shutdown_receiver, prepared.to_sse_event()).await
                {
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
            broadcast_receiver,
            current_sequence: 0,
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
}
