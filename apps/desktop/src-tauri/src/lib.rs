use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Serialize)]
pub struct DaemonConnection {
    pub port: u16,
    pub token: String,
}

struct DaemonState {
    conn: DaemonConnection,
    child: Mutex<Option<Child>>,
}

fn generate_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("piwb-{:x}-{:x}", std::process::id(), nanos)
}

fn locate_daemon_entry() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("PI_WORKBENCH_DAEMON_ENTRY") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }
    let cwd = std::env::current_dir().ok()?;
    let candidates = [
        cwd.join("packages/daemon/dist/index.js"),
        cwd.join("../../packages/daemon/dist/index.js"),
        cwd.join("../../../packages/daemon/dist/index.js"),
    ];
    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join("daemon/index.js");
            if bundled.is_file() {
                return Some(bundled);
            }
        }
    }
    None
}

fn kill_child_tree(child: &mut Child) {
    let pid = child.id();
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn spawn_daemon() -> Result<(DaemonConnection, Option<Child>), String> {
    if let Ok(port_str) = std::env::var("PI_WORKBENCH_DAEMON_PORT") {
        if let Ok(port) = port_str.parse::<u16>() {
            let token = std::env::var("PI_WORKBENCH_TOKEN").unwrap_or_default();
            return Ok((DaemonConnection { port, token }, None));
        }
    }

    let entry = locate_daemon_entry()
        .ok_or_else(|| "Could not locate packages/daemon/dist/index.js. Run `npm run build` first.".to_string())?;
    let token = generate_token();

    let mut cmd = Command::new("node");
    cmd.arg(&entry)
        .args(["--port", "0", "--token", &token])
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn Node daemon ({}): {e}", entry.display()))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture daemon stdout".to_string())?;
    let reader = BufReader::new(stdout);
    let mut ready_port: Option<u16> = None;

    for line in reader.lines().take(20) {
        let line = line.map_err(|e| format!("Daemon read error: {e}"))?;
        if let Some(json_str) = line.strip_prefix("READY:") {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(json_str) {
                if let Some(p) = val.get("port").and_then(|v| v.as_u64()) {
                    ready_port = Some(p as u16);
                    break;
                }
            }
        }
    }

    match ready_port {
        Some(port) => Ok((DaemonConnection { port, token }, Some(child))),
        None => {
            kill_child_tree(&mut child);
            Err("Daemon exited before emitting READY port".to_string())
        }
    }
}

#[tauri::command]
fn get_daemon_connection(state: State<'_, DaemonState>) -> DaemonConnection {
    state.conn.clone()
}

#[tauri::command]
async fn pick_workspace_folder(app: tauri::AppHandle) -> Option<String> {
    let picked = app.dialog().file().blocking_pick_folder();
    picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let (conn, child) = match spawn_daemon() {
        Ok(res) => res,
        Err(err) => {
            eprintln!("[local-pi-workbench] daemon launch warning: {err}; falling back to default port 41920");
            (
                DaemonConnection {
                    port: 41920,
                    token: String::new(),
                },
                None,
            )
        }
    };

    let state = DaemonState {
        conn,
        child: Mutex::new(child),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            get_daemon_connection,
            pick_workspace_folder
        ])
        .build(tauri::generate_context!())
        .expect("error while building Local Pi Workbench")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<DaemonState>();
                if let Ok(mut guard) = state.child.lock() {
                    if let Some(mut child) = guard.take() {
                        kill_child_tree(&mut child);
                    }
                };
            }
        });
}
