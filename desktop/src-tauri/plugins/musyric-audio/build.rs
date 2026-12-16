const COMMANDS: &[&str] = &[
    "set_queue",
    "play",
    "pause",
    "stop",
    "next",
    "previous",
    "seek",
    "set_repeat_mode",
    "set_volume",
    "get_state",
    "haptic",
    "minimize_app",
    "check_permissions",
    "request_permissions",
    "register_listener",
    "remove_listener",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
