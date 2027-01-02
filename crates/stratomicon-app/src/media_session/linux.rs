// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Linux native MPRIS2 (`org.mpris.MediaPlayer2.stratomicon`) D-Bus server backed by `dbus = "0.9"`.
//!
//! Runs on one dedicated lazily spawned background thread so `WebKitGTK` media playback integrates
//! synchronously with desktop media keys, `playerctl`, KDE/GNOME/Waybar/Hyprland widgets, and
//! Bluetooth AVRCP controls. Acquires the MPRIS2 bus name only while a Stratomicon Media Link
//! session is active and releases it immediately on stop, vault close, or application exit.

use std::collections::HashMap;
use std::process;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use dbus::arg::{PropMap, RefArg, Variant};
use dbus::blocking::stdintf::org_freedesktop_dbus::RequestNameReply;
use dbus::blocking::Connection;
use dbus::channel::{MatchingReceiver, Sender as DbusSender};
use dbus::message::{MatchRule, Message};
use dbus::strings::{Interface, Member};
use dbus::{MethodErr, Path as DbusPath};
use stratomicon_core::{LogLevel, LogSubsystem};
use stratomicon_protocol::CoreBridge;
use tauri::{AppHandle, Emitter, Manager};

use crate::dto::OsMediaSessionCommandDto;
use crate::MEDIA_SESSION_COMMAND_IPC_CHANNEL;

use super::state::{
    microseconds_to_seconds, SanitizedMediaSessionState, MAX_MEDIA_RATE, MIN_MEDIA_RATE,
};

/// D-Bus introspectable interface name.
const DBUS_INTROSPECTABLE_INTERFACE: &str = "org.freedesktop.DBus.Introspectable";

/// D-Bus properties interface name.
const DBUS_PROPERTIES_INTERFACE: &str = "org.freedesktop.DBus.Properties";

/// Canonical desktop entry identifier reported to MPRIS2 consumers.
const MPRIS_DESKTOP_ENTRY: &str = "stratomicon";

/// Human-readable application identity reported to MPRIS2 consumers.
const MPRIS_IDENTITY: &str = "Stratomicon";

/// Standard MPRIS2 object path.
const MPRIS_OBJECT_PATH: &str = "/org/mpris/MediaPlayer2";

/// Standard MPRIS2 player interface name.
const MPRIS_PLAYER_INTERFACE: &str = "org.mpris.MediaPlayer2.Player";

/// Standard MPRIS2 root interface name.
const MPRIS_ROOT_INTERFACE: &str = "org.mpris.MediaPlayer2";

/// Static D-Bus object path prefix used for `mpris:trackid` metadata values.
const MPRIS_TRACK_ID_PREFIX: &str = "/org/stratomicon/media/track/";

/// Maximum polling sleep slice so shutdown and state updates react within 50 ms.
const MPRIS_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Static MPRIS2 D-Bus introspection XML exposed on `/org/mpris/MediaPlayer2`.
const MPRIS_INTROSPECTION_XML: &str = r#"<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node name="/org/mpris/MediaPlayer2">
  <interface name="org.freedesktop.DBus.Introspectable">
    <method name="Introspect">
      <arg name="xml_data" type="s" direction="out"/>
    </method>
  </interface>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="property_name" type="s" direction="in"/>
      <arg name="value" type="v" direction="out"/>
    </method>
    <method name="GetAll">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="properties" type="a{sv}" direction="out"/>
    </method>
    <method name="Set">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="property_name" type="s" direction="in"/>
      <arg name="value" type="v" direction="in"/>
    </method>
    <signal name="PropertiesChanged">
      <arg name="interface_name" type="s"/>
      <arg name="changed_properties" type="a{sv}"/>
      <arg name="invalidated_properties" type="as"/>
    </signal>
  </interface>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <method name="Quit"/>
    <property name="CanQuit" type="b" access="read"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="HasTrackList" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
    <property name="SupportedUriSchemes" type="as" access="read"/>
    <property name="SupportedMimeTypes" type="as" access="read"/>
  </interface>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="Pause"/>
    <method name="PlayPause"/>
    <method name="Stop"/>
    <method name="Play"/>
    <method name="Seek">
      <arg name="Offset" type="x" direction="in"/>
    </method>
    <method name="SetPosition">
      <arg name="TrackId" type="o" direction="in"/>
      <arg name="Position" type="x" direction="in"/>
    </method>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Rate" type="d" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Volume" type="d" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="MinimumRate" type="d" access="read"/>
    <property name="MaximumRate" type="d" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
    <property name="CanControl" type="b" access="read"/>
  </interface>
</node>
"#;

/// Control messages sent from IPC handlers to the dedicated MPRIS2 D-Bus worker thread.
enum MprisControlMessage {
    Clear,
    Shutdown,
    Update(SanitizedMediaSessionState),
}

/// Live worker thread handle owned by [`LinuxMprisService`].
struct MprisWorkerHandle {
    join_handle: Option<JoinHandle<()>>,
    sender: Sender<MprisControlMessage>,
}

/// Mutable state owned exclusively by the MPRIS2 D-Bus thread.
struct MprisThreadState {
    active_bus_name: Option<String>,
    active_session: Option<SanitizedMediaSessionState>,
    track_seq: u64,
}

impl MprisThreadState {
    fn new() -> Self {
        Self {
            active_bus_name: None,
            active_session: None,
            track_seq: 1,
        }
    }

    fn current_track_id(&self) -> String {
        format!("{MPRIS_TRACK_ID_PREFIX}{}", self.track_seq)
    }
}

/// Thread-safe handle managing the lazy Linux MPRIS2 D-Bus service.
pub(crate) struct LinuxMprisService {
    session_bus_unavailable: Arc<AtomicBool>,
    worker: Mutex<Option<MprisWorkerHandle>>,
}

impl LinuxMprisService {
    /// Creates an idle Linux MPRIS2 service handle.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            session_bus_unavailable: Arc::new(AtomicBool::new(false)),
            worker: Mutex::new(None),
        }
    }

    /// Clears active media metadata and releases the MPRIS2 bus name when a worker is running.
    pub(crate) fn clear(&self) {
        if let Ok(guard) = self.worker.lock() {
            if let Some(handle) = guard.as_ref() {
                let _ = handle.sender.send(MprisControlMessage::Clear);
            }
        }
    }

    /// Stops and joins the dedicated MPRIS2 D-Bus worker thread cleanly.
    pub(crate) fn shutdown(&self) {
        let taken = self.worker.lock().ok().and_then(|mut guard| guard.take());
        if let Some(mut handle) = taken {
            let _ = handle.sender.send(MprisControlMessage::Shutdown);
            if let Some(join_handle) = handle.join_handle.take() {
                let _ = join_handle.join();
            }
        }
    }

    /// Updates active MPRIS2 metadata/playback state, lazily spawning the worker thread on first call.
    pub(crate) fn update(
        &self,
        app_handle: AppHandle,
        bridge: &CoreBridge,
        state: SanitizedMediaSessionState,
    ) {
        if self.session_bus_unavailable.load(Ordering::Relaxed) {
            return;
        }
        let Ok(mut guard) = self.worker.lock() else {
            return;
        };
        if let Some(existing) = guard.as_ref() {
            if existing
                .sender
                .send(MprisControlMessage::Update(state.clone()))
                .is_ok()
            {
                return;
            }
        }
        if let Some(mut exited) = guard.take() {
            if let Some(join_handle) = exited.join_handle.take() {
                let _ = join_handle.join();
            }
        }
        if self.session_bus_unavailable.load(Ordering::Relaxed) {
            return;
        }
        let (sender, receiver) = mpsc::channel();
        if sender.send(MprisControlMessage::Update(state)).is_err() {
            return;
        }
        let bus_unavailable = Arc::clone(&self.session_bus_unavailable);
        let worker_bridge = bridge.clone();
        let spawn_result = thread::Builder::new()
            .name("stratomicon-mpris".to_owned())
            .spawn(move || {
                run_mpris_worker(&app_handle, &worker_bridge, &receiver, &bus_unavailable);
            });
        match spawn_result {
            Ok(join_handle) => {
                *guard = Some(MprisWorkerHandle {
                    join_handle: Some(join_handle),
                    sender,
                });
            }
            Err(error) => {
                log_mpris_diagnostic(
                    bridge,
                    LogLevel::Warn,
                    "media_session.worker_spawn_failed",
                    &format!("{:?}", error.kind()),
                );
            }
        }
    }
}

/// Runs the dedicated session D-Bus loop serving MPRIS2 requests until [`MprisControlMessage::Shutdown`].
fn run_mpris_worker(
    app_handle: &AppHandle,
    bridge: &CoreBridge,
    receiver: &Receiver<MprisControlMessage>,
    session_bus_unavailable: &AtomicBool,
) {
    let connection = match Connection::new_session() {
        Ok(conn) => conn,
        Err(error) => {
            // Degrade gracefully without respawning threads when no session D-Bus exists (for example headless CI).
            session_bus_unavailable.store(true, Ordering::Relaxed);
            log_mpris_diagnostic(
                bridge,
                LogLevel::Debug,
                "media_session.dbus_unavailable",
                error.name().unwrap_or("dbus_connect_failed"),
            );
            return;
        }
    };

    let shared_state = Arc::new(Mutex::new(MprisThreadState::new()));
    let handler_state = Arc::clone(&shared_state);
    let handler_app = app_handle.clone();
    let handler_bridge = bridge.clone();

    let mut rule = MatchRule::new_method_call();
    rule.path = Some(DbusPath::from(MPRIS_OBJECT_PATH));
    let _token = connection.start_receive(
        rule,
        Box::new(move |message, conn| {
            handle_mpris_method_call(
                &message,
                conn,
                &handler_app,
                &handler_bridge,
                &handler_state,
            );
            true
        }),
    );

    let mut should_exit = false;
    while !should_exit {
        loop {
            match receiver.try_recv() {
                Ok(MprisControlMessage::Update(next_state)) => {
                    apply_mpris_update(&connection, bridge, &shared_state, next_state);
                }
                Ok(MprisControlMessage::Clear) => {
                    apply_mpris_clear(&connection, bridge, &shared_state);
                }
                Ok(MprisControlMessage::Shutdown) | Err(TryRecvError::Disconnected) => {
                    apply_mpris_clear(&connection, bridge, &shared_state);
                    should_exit = true;
                    break;
                }
                Err(TryRecvError::Empty) => break,
            }
        }
        if should_exit {
            break;
        }
        if let Err(error) = connection.process(MPRIS_POLL_INTERVAL) {
            log_mpris_diagnostic(
                bridge,
                LogLevel::Warn,
                "media_session.dbus_process_failed",
                error.name().unwrap_or("dbus_process_failed"),
            );
            break;
        }
    }
}

/// Acquires the MPRIS2 bus name on first playback and broadcasts changed player properties.
fn apply_mpris_update(
    connection: &Connection,
    bridge: &CoreBridge,
    shared_state: &Arc<Mutex<MprisThreadState>>,
    next_state: SanitizedMediaSessionState,
) {
    let Ok(mut state) = shared_state.lock() else {
        return;
    };
    if state.active_bus_name.is_none() {
        state.active_bus_name = claim_mpris_bus_name(connection, bridge);
        if state.active_bus_name.is_none() {
            return;
        }
    }
    let metadata_changed = state.active_session.as_ref().is_none_or(|prev| {
        prev.title != next_state.title
            || prev.subtitle != next_state.subtitle
            || prev.duration_micros != next_state.duration_micros
            || prev.kind != next_state.kind
    });
    if metadata_changed {
        state.track_seq = state.track_seq.saturating_add(1);
    }
    state.active_session = Some(next_state);
    let props = build_player_properties(&state);
    drop(state);
    emit_player_properties_changed(connection, bridge, props);
}

/// Emits `"Stopped"` and releases the MPRIS2 bus name so idle Stratomicon leaves no dead widget.
fn apply_mpris_clear(
    connection: &Connection,
    bridge: &CoreBridge,
    shared_state: &Arc<Mutex<MprisThreadState>>,
) {
    let Ok(mut state) = shared_state.lock() else {
        return;
    };
    let had_session = state.active_session.take().is_some();
    if had_session {
        let props = build_player_properties(&state);
        emit_player_properties_changed(connection, bridge, props);
    }
    if let Some(bus_name) = state.active_bus_name.take() {
        if let Err(error) = connection.release_name(bus_name) {
            log_mpris_diagnostic(
                bridge,
                LogLevel::Debug,
                "media_session.dbus_release_failed",
                error.name().unwrap_or("dbus_release_failed"),
            );
        }
    }
}

/// Claims `org.mpris.MediaPlayer2.stratomicon` or an instance-scoped fallback bus name.
fn claim_mpris_bus_name(connection: &Connection, bridge: &CoreBridge) -> Option<String> {
    let primary_bus_name = format!("{MPRIS_ROOT_INTERFACE}.{MPRIS_DESKTOP_ENTRY}");
    if matches!(
        connection.request_name(&primary_bus_name, false, true, false),
        Ok(RequestNameReply::PrimaryOwner | RequestNameReply::AlreadyOwner)
    ) {
        return Some(primary_bus_name);
    }
    let instance_name = format!("{primary_bus_name}.instance{}", process::id());
    match connection.request_name(&instance_name, false, true, false) {
        Ok(RequestNameReply::PrimaryOwner | RequestNameReply::AlreadyOwner) => Some(instance_name),
        Ok(reply) => {
            log_mpris_diagnostic(
                bridge,
                LogLevel::Debug,
                "media_session.dbus_claim_failed",
                &format!("{reply:?}"),
            );
            None
        }
        Err(error) => {
            log_mpris_diagnostic(
                bridge,
                LogLevel::Debug,
                "media_session.dbus_claim_failed",
                error.name().unwrap_or("dbus_request_name_failed"),
            );
            None
        }
    }
}

/// Dispatches one incoming D-Bus method call addressed to `/org/mpris/MediaPlayer2`.
fn handle_mpris_method_call(
    message: &Message,
    connection: &Connection,
    app_handle: &AppHandle,
    bridge: &CoreBridge,
    shared_state: &Arc<Mutex<MprisThreadState>>,
) {
    let interface_name = message.interface();
    let member_name = message.member();
    let interface_str = interface_name.as_deref().unwrap_or("");
    let member_str = member_name.as_deref().unwrap_or("");

    let reply = match (interface_str, member_str) {
        (DBUS_INTROSPECTABLE_INTERFACE, "Introspect") => {
            message.method_return().append1(MPRIS_INTROSPECTION_XML)
        }
        (DBUS_PROPERTIES_INTERFACE, "Get") => handle_properties_get(message, shared_state),
        (DBUS_PROPERTIES_INTERFACE, "GetAll") => handle_properties_get_all(message, shared_state),
        (DBUS_PROPERTIES_INTERFACE, "Set") => {
            MethodErr::ro_property("Property").to_message(message)
        }
        (MPRIS_ROOT_INTERFACE, "Raise") => {
            raise_main_window(app_handle);
            emit_media_command(app_handle, bridge, "raise", None);
            message.method_return()
        }
        (MPRIS_ROOT_INTERFACE, "Quit") => message.method_return(),
        (MPRIS_PLAYER_INTERFACE, "Play") => {
            emit_media_command(app_handle, bridge, "play", None);
            message.method_return()
        }
        (MPRIS_PLAYER_INTERFACE, "Pause") => {
            emit_media_command(app_handle, bridge, "pause", None);
            message.method_return()
        }
        (MPRIS_PLAYER_INTERFACE, "PlayPause") => {
            emit_media_command(app_handle, bridge, "play_pause", None);
            message.method_return()
        }
        (MPRIS_PLAYER_INTERFACE, "Stop") => {
            emit_media_command(app_handle, bridge, "stop", None);
            message.method_return()
        }
        (MPRIS_PLAYER_INTERFACE, "Next") => {
            emit_media_command(app_handle, bridge, "next", None);
            message.method_return()
        }
        (MPRIS_PLAYER_INTERFACE, "Previous") => {
            emit_media_command(app_handle, bridge, "previous", None);
            message.method_return()
        }
        (MPRIS_PLAYER_INTERFACE, "Seek") => match message.read1::<i64>() {
            Ok(offset_micros) => {
                emit_media_command(
                    app_handle,
                    bridge,
                    "seek_by",
                    Some(microseconds_to_seconds(offset_micros)),
                );
                message.method_return()
            }
            Err(_) => MethodErr::invalid_arg("Offset").to_message(message),
        },
        (MPRIS_PLAYER_INTERFACE, "SetPosition") => match message.read2::<DbusPath<'_>, i64>() {
            Ok((track_id, position_micros)) => {
                let matches_current = shared_state.lock().is_ok_and(|state| {
                    state.active_session.is_some()
                        && &*track_id == state.current_track_id().as_str()
                });
                if matches_current && position_micros >= 0 {
                    emit_media_command(
                        app_handle,
                        bridge,
                        "seek_to",
                        Some(microseconds_to_seconds(position_micros)),
                    );
                }
                message.method_return()
            }
            Err(_) => MethodErr::invalid_arg("SetPosition").to_message(message),
        },
        _ => MethodErr::no_method(&member_str).to_message(message),
    };
    if connection.send(reply).is_err() {
        log_mpris_diagnostic(
            bridge,
            LogLevel::Debug,
            "media_session.dbus_send_failed",
            "method_reply",
        );
    }
}

/// Handles `org.freedesktop.DBus.Properties.Get(interface, property)`.
fn handle_properties_get(
    message: &Message,
    shared_state: &Arc<Mutex<MprisThreadState>>,
) -> Message {
    let Ok((interface_name, property_name)) = message.read2::<String, String>() else {
        return MethodErr::invalid_arg("Get").to_message(message);
    };
    let Ok(state) = shared_state.lock() else {
        return MethodErr::failed("MPRIS state unavailable").to_message(message);
    };
    let props = match interface_name.as_str() {
        MPRIS_ROOT_INTERFACE => build_root_properties(),
        MPRIS_PLAYER_INTERFACE => build_player_properties(&state),
        _ => return MethodErr::no_property(&property_name).to_message(message),
    };
    if let Some(value) = props.get(&property_name) {
        message.method_return().append1(value)
    } else {
        MethodErr::no_property(&property_name).to_message(message)
    }
}

/// Handles `org.freedesktop.DBus.Properties.GetAll(interface)`.
fn handle_properties_get_all(
    message: &Message,
    shared_state: &Arc<Mutex<MprisThreadState>>,
) -> Message {
    let Ok(interface_name) = message.read1::<String>() else {
        return MethodErr::invalid_arg("GetAll").to_message(message);
    };
    let Ok(state) = shared_state.lock() else {
        return MethodErr::failed("MPRIS state unavailable").to_message(message);
    };
    let props = match interface_name.as_str() {
        MPRIS_ROOT_INTERFACE => build_root_properties(),
        MPRIS_PLAYER_INTERFACE => build_player_properties(&state),
        _ => HashMap::new(),
    };
    message.method_return().append1(props)
}

/// Builds the read-only `org.mpris.MediaPlayer2` property map.
fn build_root_properties() -> PropMap {
    let mut props: PropMap = HashMap::with_capacity(7);
    props.insert("CanQuit".to_owned(), Variant(Box::new(false)));
    props.insert("CanRaise".to_owned(), Variant(Box::new(true)));
    props.insert("HasTrackList".to_owned(), Variant(Box::new(false)));
    props.insert(
        "Identity".to_owned(),
        Variant(Box::new(MPRIS_IDENTITY.to_owned())),
    );
    props.insert(
        "DesktopEntry".to_owned(),
        Variant(Box::new(MPRIS_DESKTOP_ENTRY.to_owned())),
    );
    props.insert(
        "SupportedUriSchemes".to_owned(),
        Variant(Box::new(Vec::<String>::new())),
    );
    props.insert(
        "SupportedMimeTypes".to_owned(),
        Variant(Box::new(vec![
            "audio/mpeg".to_owned(),
            "audio/ogg".to_owned(),
            "audio/flac".to_owned(),
            "video/mp4".to_owned(),
            "video/webm".to_owned(),
        ])),
    );
    props
}

/// Builds the `org.mpris.MediaPlayer2.Player` property map reflecting live state and position.
fn build_player_properties(state: &MprisThreadState) -> PropMap {
    let mut props: PropMap = HashMap::with_capacity(13);
    if let Some(session) = state.active_session.as_ref() {
        let now = Instant::now();
        let metadata = build_track_metadata(state, session);
        props.insert(
            "PlaybackStatus".to_owned(),
            Variant(Box::new(session.playback_status().to_owned())),
        );
        props.insert("Rate".to_owned(), Variant(Box::new(session.playback_rate)));
        props.insert("Metadata".to_owned(), Variant(Box::new(metadata)));
        props.insert("Volume".to_owned(), Variant(Box::new(1.0_f64)));
        props.insert(
            "Position".to_owned(),
            Variant(Box::new(session.interpolated_position_micros(now))),
        );
        props.insert("MinimumRate".to_owned(), Variant(Box::new(MIN_MEDIA_RATE)));
        props.insert("MaximumRate".to_owned(), Variant(Box::new(MAX_MEDIA_RATE)));
        props.insert("CanGoNext".to_owned(), Variant(Box::new(session.can_next)));
        props.insert(
            "CanGoPrevious".to_owned(),
            Variant(Box::new(session.can_previous)),
        );
        props.insert("CanPlay".to_owned(), Variant(Box::new(true)));
        props.insert("CanPause".to_owned(), Variant(Box::new(true)));
        props.insert("CanSeek".to_owned(), Variant(Box::new(session.can_seek)));
        props.insert("CanControl".to_owned(), Variant(Box::new(true)));
    } else {
        let empty_metadata: PropMap = HashMap::new();
        props.insert(
            "PlaybackStatus".to_owned(),
            Variant(Box::new("Stopped".to_owned())),
        );
        props.insert("Rate".to_owned(), Variant(Box::new(1.0_f64)));
        props.insert("Metadata".to_owned(), Variant(Box::new(empty_metadata)));
        props.insert("Volume".to_owned(), Variant(Box::new(1.0_f64)));
        props.insert("Position".to_owned(), Variant(Box::new(0_i64)));
        props.insert("MinimumRate".to_owned(), Variant(Box::new(MIN_MEDIA_RATE)));
        props.insert("MaximumRate".to_owned(), Variant(Box::new(MAX_MEDIA_RATE)));
        props.insert("CanGoNext".to_owned(), Variant(Box::new(false)));
        props.insert("CanGoPrevious".to_owned(), Variant(Box::new(false)));
        props.insert("CanPlay".to_owned(), Variant(Box::new(false)));
        props.insert("CanPause".to_owned(), Variant(Box::new(false)));
        props.insert("CanSeek".to_owned(), Variant(Box::new(false)));
        props.insert("CanControl".to_owned(), Variant(Box::new(true)));
    }
    props
}

/// Builds the MPRIS2 `Metadata` (`a{sv}`) map for the active media track.
fn build_track_metadata(state: &MprisThreadState, session: &SanitizedMediaSessionState) -> PropMap {
    let mut metadata: PropMap = HashMap::with_capacity(5);
    metadata.insert(
        "mpris:trackid".to_owned(),
        Variant(Box::new(DbusPath::from(state.current_track_id())) as Box<dyn RefArg>),
    );
    metadata.insert(
        "xesam:title".to_owned(),
        Variant(Box::new(session.title.clone()) as Box<dyn RefArg>),
    );
    let artist = if session.subtitle.is_empty() {
        MPRIS_IDENTITY.to_owned()
    } else {
        session.subtitle.clone()
    };
    metadata.insert(
        "xesam:artist".to_owned(),
        Variant(Box::new(vec![artist]) as Box<dyn RefArg>),
    );
    metadata.insert(
        "xesam:album".to_owned(),
        Variant(Box::new(MPRIS_IDENTITY.to_owned()) as Box<dyn RefArg>),
    );
    if session.duration_micros > 0 {
        metadata.insert(
            "mpris:length".to_owned(),
            Variant(Box::new(session.duration_micros) as Box<dyn RefArg>),
        );
    }
    metadata
}

/// Emits `org.freedesktop.DBus.Properties.PropertiesChanged` for `org.mpris.MediaPlayer2.Player`.
fn emit_player_properties_changed(connection: &Connection, bridge: &CoreBridge, props: PropMap) {
    let signal = Message::signal(
        &DbusPath::from(MPRIS_OBJECT_PATH),
        &Interface::from(DBUS_PROPERTIES_INTERFACE),
        &Member::from("PropertiesChanged"),
    )
    .append3(MPRIS_PLAYER_INTERFACE, props, Vec::<String>::new());
    if connection.send(signal).is_err() {
        log_mpris_diagnostic(
            bridge,
            LogLevel::Debug,
            "media_session.dbus_send_failed",
            "properties_changed",
        );
    }
}

/// Emits one sanitized external OS media command to the frontend Shell over Tauri IPC events.
fn emit_media_command(
    app_handle: &AppHandle,
    bridge: &CoreBridge,
    action: &'static str,
    seconds: Option<f64>,
) {
    let payload = OsMediaSessionCommandDto { action, seconds };
    if app_handle
        .emit(MEDIA_SESSION_COMMAND_IPC_CHANNEL, payload)
        .is_err()
    {
        log_mpris_diagnostic(
            bridge,
            LogLevel::Warn,
            "media_session.ipc_emit_failed",
            action,
        );
    }
}

/// Records a sanitized MPRIS2 D-Bus or IPC transport diagnostic without leaking track metadata.
fn log_mpris_diagnostic(bridge: &CoreBridge, level: LogLevel, event: &'static str, detail: &str) {
    let _ = bridge.log_event_lazy(level, LogSubsystem::Transport, event, None, |fields| {
        fields.insert("detail".to_owned(), detail.to_owned());
        fields.insert("platform".to_owned(), "linux-mpris".to_owned());
    });
}

/// Unminimizes, shows, and focuses the main Stratomicon window when requested via MPRIS2 `Raise`.
fn raise_main_window(app_handle: &AppHandle) {
    if let Some(window) = app_handle.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}
