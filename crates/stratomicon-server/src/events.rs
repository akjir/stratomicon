// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded Server-Sent Events (SSE) stream bridge backed by shared `stratomicon-protocol` event DTOs.

use std::convert::Infallible;
use std::pin::Pin;
use std::task::{Context, Poll};

use axum::response::sse::Event;
use futures_core::Stream;
use stratomicon_core::{CoreEventEnvelope, EventReplay};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{broadcast, mpsc};

pub use stratomicon_protocol::{CoreEventDto, CoreEventEnvelopeDto};

/// Maximum buffered outbound SSE frames per connected HTTP client.
const SSE_CLIENT_CHANNEL_CAPACITY: usize = 128;

/// Initial state collected atomically before spawning an HTTP client's SSE bridge task.
pub(crate) struct EventStreamSetup {
    /// Live broadcast receiver registered before inspecting the core replay buffer.
    pub broadcast_rx: broadcast::Receiver<CoreEventEnvelope>,
    /// Latest committed event sequence number at subscribe time.
    pub current_seq: u64,
    /// Optional replay result computed when the client supplied `Last-Event-ID` or `?since=`.
    pub replay: Option<EventReplay>,
    /// Current core vault epoch counter at subscribe time.
    pub vault_epoch: u64,
}

/// Bounded `futures_core::Stream` delivering SSE frames from a background Tokio bridge task.
pub(crate) struct SseEventStream {
    receiver: mpsc::Receiver<Event>,
}

impl SseEventStream {
    /// Spawns a bounded SSE bridge task that replays missed events and streams live broadcasts.
    #[must_use]
    pub(crate) fn spawn(setup: EventStreamSetup) -> Self {
        let (sender, receiver) = mpsc::channel(SSE_CLIENT_CHANNEL_CAPACITY);
        tokio::spawn(async move {
            run_sse_bridge(setup, sender).await;
        });
        Self { receiver }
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

/// Formats one committed [`CoreEventEnvelope`] into a canonical SSE frame with `id`, `event`, and JSON `data`.
fn format_envelope_sse_event(envelope: CoreEventEnvelope) -> Option<Event> {
    let event_type = envelope.event.event_type();
    let seq = envelope.seq;
    let dto = CoreEventEnvelopeDto::from(envelope);
    let data = serde_json::to_string(&dto).ok()?;
    Some(
        Event::default()
            .id(seq.to_string())
            .event(event_type)
            .data(data),
    )
}

/// Formats a synthetic `resync_required` SSE frame signaling that the client must refresh snapshots.
fn format_resync_sse_event(current_seq: u64, vault_epoch: u64, reason: &str) -> Option<Event> {
    let dto = CoreEventEnvelopeDto {
        event: CoreEventDto::ResyncRequired {
            reason: reason.to_owned(),
        },
        seq: current_seq,
        source: "core",
        vault_epoch,
    };
    let data = serde_json::to_string(&dto).ok()?;
    Some(
        Event::default()
            .id(current_seq.to_string())
            .event("resync_required")
            .data(data),
    )
}

/// Drives replay delivery and live broadcast forwarding until the client disconnects.
async fn run_sse_bridge(setup: EventStreamSetup, sender: mpsc::Sender<Event>) {
    let mut broadcast_rx = setup.broadcast_rx;
    let mut last_sent_seq = setup.current_seq;
    let mut latest_vault_epoch = setup.vault_epoch;

    if let Some(replay) = setup.replay {
        match replay {
            EventReplay::Events(envelopes) => {
                for envelope in envelopes {
                    last_sent_seq = envelope.seq;
                    latest_vault_epoch = envelope.vault_epoch;
                    if let Some(frame) = format_envelope_sse_event(envelope) {
                        if sender.send(frame).await.is_err() {
                            return;
                        }
                    }
                }
            }
            EventReplay::ResyncRequired {
                current_seq,
                reason,
            } => {
                last_sent_seq = current_seq;
                if let Some(frame) =
                    format_resync_sse_event(current_seq, latest_vault_epoch, reason)
                {
                    if sender.send(frame).await.is_err() {
                        return;
                    }
                }
            }
        }
    }

    loop {
        match broadcast_rx.recv().await {
            Ok(envelope) => {
                if envelope.seq <= last_sent_seq {
                    continue;
                }
                last_sent_seq = envelope.seq;
                latest_vault_epoch = envelope.vault_epoch;
                if let Some(frame) = format_envelope_sse_event(envelope) {
                    if sender.send(frame).await.is_err() {
                        break;
                    }
                }
            }
            Err(RecvError::Lagged(_)) => {
                if let Some(frame) =
                    format_resync_sse_event(last_sent_seq, latest_vault_epoch, "stream_lagged")
                {
                    if sender.send(frame).await.is_err() {
                        break;
                    }
                }
            }
            Err(RecvError::Closed) => break,
        }
    }
}
