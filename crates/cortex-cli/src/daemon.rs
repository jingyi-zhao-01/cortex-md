use std::fs;
use std::io::{self, BufReader, Read, Write};
use std::net::Shutdown;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::backend::ContextBackend;
use crate::mcp::run_stdio_loop;

/// Returns the default Unix domain socket path for a cortex-md data directory:
/// `<data_dir>/.index/cortex.sock`.
pub fn default_socket_path(data_dir: &Path) -> PathBuf {
    data_dir.join(".index").join("cortex.sock")
}

struct ActiveGuard {
    active: Arc<AtomicUsize>,
    last_activity: Arc<Mutex<Instant>>,
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        if let Ok(mut ts) = self.last_activity.lock() {
            *ts = Instant::now();
        }
        self.active.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Runs the shared Unix socket daemon with an idle auto-exit timeout in seconds.
/// Pass `idle_timeout_secs = 0` to disable idle auto-shutdown.
pub fn run_daemon(
    backend: Arc<dyn ContextBackend>,
    socket_path: &Path,
    idle_timeout_secs: u64,
) -> Result<(), String> {
    let timeout = if idle_timeout_secs == 0 {
        None
    } else {
        Some(Duration::from_secs(idle_timeout_secs))
    };
    run_daemon_with_duration(backend, socket_path, timeout)
}

/// Internal/testable daemon runner accepting an explicit `Option<Duration>` idle timeout.
pub fn run_daemon_with_duration(
    backend: Arc<dyn ContextBackend>,
    socket_path: &Path,
    idle_timeout: Option<Duration>,
) -> Result<(), String> {
    if let Some(parent) = socket_path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Failed to create socket directory {}: {e}",
                parent.display()
            )
        })?;
    }

    if socket_path.exists() {
        match UnixStream::connect(socket_path) {
            Ok(_) => {
                return Err(format!(
                    "Daemon is already listening on {}",
                    socket_path.display()
                ));
            }
            Err(_) => {
                // Stale socket file from a previous crash/exit; remove it.
                fs::remove_file(socket_path).map_err(|e| {
                    format!(
                        "Failed to remove stale socket {}: {e}",
                        socket_path.display()
                    )
                })?;
            }
        }
    }

    let listener = UnixListener::bind(socket_path)
        .map_err(|e| format!("Failed to bind Unix socket {}: {e}", socket_path.display()))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Failed to set non-blocking listener: {e}"))?;

    let active_connections = Arc::new(AtomicUsize::new(0));
    let last_activity = Arc::new(Mutex::new(Instant::now()));

    let result = loop {
        match listener.accept() {
            Ok((stream, _addr)) => {
                if let Err(e) = stream.set_nonblocking(false) {
                    eprintln!("cortex-md daemon: failed to set client blocking mode: {e}");
                    continue;
                }
                active_connections.fetch_add(1, Ordering::SeqCst);
                if let Ok(mut ts) = last_activity.lock() {
                    *ts = Instant::now();
                }

                let backend_clone = Arc::clone(&backend);
                let active_clone = Arc::clone(&active_connections);
                let last_clone = Arc::clone(&last_activity);

                thread::spawn(move || {
                    let _guard = ActiveGuard {
                        active: active_clone,
                        last_activity: last_clone,
                    };
                    let read_stream = match stream.try_clone() {
                        Ok(s) => s,
                        Err(_) => return,
                    };
                    let reader = BufReader::new(read_stream);
                    let _ = run_stdio_loop(backend_clone.as_ref(), reader, stream);
                });
            }
            Err(ref e) if e.kind() == io::ErrorKind::WouldBlock => {
                if let Some(limit) = idle_timeout {
                    if active_connections.load(Ordering::SeqCst) == 0 {
                        let elapsed = last_activity
                            .lock()
                            .map(|ts| ts.elapsed())
                            .unwrap_or(Duration::ZERO);
                        if elapsed >= limit {
                            break Ok(());
                        }
                    }
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                break Err(format!("Unix socket accept error: {e}"));
            }
        }
    };

    // Clean up socket file on shutdown
    let _ = fs::remove_file(socket_path);
    result
}

/// Bridges an arbitrary `Read`/`Write` pair (such as local stdio) bidirectionally to a `UnixStream`
/// using two lightweight OS threads.
pub fn bridge_streams<R, W>(mut reader: R, mut writer: W, stream: UnixStream) -> Result<(), String>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    let mut stream_read = stream
        .try_clone()
        .map_err(|e| format!("Failed to clone UnixStream: {e}"))?;
    let mut stream_write = stream;

    let to_daemon = thread::spawn(move || -> io::Result<()> {
        io::copy(&mut reader, &mut stream_write)?;
        let _ = stream_write.flush();
        let _ = stream_write.shutdown(Shutdown::Write);
        Ok(())
    });

    let from_daemon = thread::spawn(move || -> io::Result<()> {
        io::copy(&mut stream_read, &mut writer)?;
        let _ = writer.flush();
        Ok(())
    });

    let r1 = to_daemon
        .join()
        .map_err(|_| "Proxy stdin->daemon thread panicked".to_string())?;
    let r2 = from_daemon
        .join()
        .map_err(|_| "Proxy daemon->stdout thread panicked".to_string())?;

    if let Err(e) = r1 {
        if e.kind() != io::ErrorKind::BrokenPipe {
            return Err(format!("Proxy write error: {e}"));
        }
    }
    if let Err(e) = r2 {
        if e.kind() != io::ErrorKind::BrokenPipe {
            return Err(format!("Proxy read error: {e}"));
        }
    }
    Ok(())
}

/// Connects to the shared Unix socket daemon (spawning it via `spawn_daemon_cmd` if not running),
/// then bridges local stdin/stdout <-> `UnixStream` bidirectionally.
pub fn run_shared_mcp_proxy(
    socket_path: &Path,
    spawn_daemon_cmd: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let stream = match UnixStream::connect(socket_path) {
        Ok(s) => s,
        Err(_) => {
            spawn_daemon_cmd()?;
            let mut connected = None;
            for _ in 0..40 {
                thread::sleep(Duration::from_millis(50));
                if let Ok(s) = UnixStream::connect(socket_path) {
                    connected = Some(s);
                    break;
                }
            }
            connected.ok_or_else(|| {
                format!(
                    "Timed out waiting for cortex-md daemon at {}",
                    socket_path.display()
                )
            })?
        }
    };

    bridge_streams(io::stdin(), io::stdout(), stream)
}

#[cfg(test)]
mod tests {
    use std::io::BufRead;
    use std::time::{SystemTime, UNIX_EPOCH};

    use serde_json::{json, Value};

    use super::*;
    use crate::backend::MockBackend;

    fn temp_socket_path(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("cortex-md-test-{label}-{nanos}"))
            .join(".index")
            .join("cortex.sock")
    }

    #[test]
    fn test_default_socket_path() {
        let p = default_socket_path(Path::new("/tmp/cortex-home"));
        assert_eq!(p, PathBuf::from("/tmp/cortex-home/.index/cortex.sock"));
    }

    #[test]
    fn test_daemon_multi_client_concurrency_and_idle_shutdown() {
        let socket_path = temp_socket_path("concurrent");
        let backend: Arc<dyn ContextBackend> = Arc::new(MockBackend::new());

        // Start daemon with short idle timeout (400ms) so test finishes quickly
        let daemon_sock = socket_path.clone();
        let daemon_backend = Arc::clone(&backend);
        let daemon_handle = thread::spawn(move || {
            run_daemon_with_duration(
                daemon_backend,
                &daemon_sock,
                Some(Duration::from_millis(400)),
            )
        });

        // Wait until socket is ready
        let mut ready = false;
        for _ in 0..40 {
            if UnixStream::connect(&socket_path).is_ok() {
                ready = true;
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(ready, "Daemon socket did not become ready in time");

        // Spawn 5 concurrent client threads sending MCP tools/call requests simultaneously
        let mut clients = Vec::new();
        for i in 0..5 {
            let sock = socket_path.clone();
            clients.push(thread::spawn(move || {
                let mut stream = UnixStream::connect(&sock).expect("client connect");
                let write_req = json!({
                    "jsonrpc": "2.0",
                    "id": i * 10 + 1,
                    "method": "tools/call",
                    "params": {
                        "name": "context_write",
                        "arguments": {
                            "title": format!("Concurrent Entry {i}"),
                            "l0": format!("Written concurrently by client thread {i}"),
                            "domain": "concurrency",
                            "direct": true
                        }
                    }
                });
                let stats_req = json!({
                    "jsonrpc": "2.0",
                    "id": i * 10 + 2,
                    "method": "tools/call",
                    "params": {
                        "name": "context_stats",
                        "arguments": {}
                    }
                });

                writeln!(stream, "{}", write_req).unwrap();
                writeln!(stream, "{}", stats_req).unwrap();
                stream.flush().unwrap();
                stream.shutdown(Shutdown::Write).unwrap();

                let reader = BufReader::new(stream);
                let lines: Vec<String> = reader.lines().map(|l| l.unwrap()).collect();
                assert_eq!(lines.len(), 2, "Client {i} expected 2 responses");

                let r1: Value = serde_json::from_str(&lines[0]).unwrap();
                let r2: Value = serde_json::from_str(&lines[1]).unwrap();
                assert_eq!(r1["id"], i * 10 + 1);
                assert_eq!(r1["result"]["isError"], false);
                assert_eq!(r2["id"], i * 10 + 2);
                assert_eq!(r2["result"]["isError"], false);
            }));
        }

        for handle in clients {
            handle.join().expect("client thread should succeed");
        }

        // Verify all 5 writes landed in the shared backend
        let final_stats = backend.stats().unwrap();
        assert_eq!(final_stats["total_entries"], 5);

        // Wait for idle auto-shutdown
        let daemon_res = daemon_handle
            .join()
            .expect("daemon thread should exit cleanly");
        assert!(daemon_res.is_ok(), "daemon returned error: {daemon_res:?}");

        // Socket file should be cleaned up on idle exit
        assert!(
            !socket_path.exists(),
            "Socket file should be removed after idle auto-shutdown"
        );

        // Cleanup temp parent dir
        if let Some(root) = socket_path.parent().and_then(|p| p.parent()) {
            let _ = fs::remove_dir_all(root);
        }
    }

    #[test]
    fn test_stale_socket_cleanup_and_proxy_bridge() {
        let socket_path = temp_socket_path("stale-proxy");
        fs::create_dir_all(socket_path.parent().unwrap()).unwrap();
        // Create a stale regular file at the socket path
        fs::write(&socket_path, b"stale").unwrap();

        let backend: Arc<dyn ContextBackend> = Arc::new(MockBackend::new());
        let daemon_sock = socket_path.clone();
        let daemon_backend = Arc::clone(&backend);
        let daemon_handle = thread::spawn(move || {
            run_daemon_with_duration(
                daemon_backend,
                &daemon_sock,
                Some(Duration::from_millis(300)),
            )
        });

        let mut stream = None;
        for _ in 0..40 {
            if let Ok(s) = UnixStream::connect(&socket_path) {
                stream = Some(s);
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        let stream = stream.expect("daemon should replace stale socket and accept connections");

        let input =
            io::Cursor::new(b"{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\"}\n".to_vec());
        let shared_out = Arc::new(Mutex::new(Vec::<u8>::new()));
        struct SharedWriter(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedWriter {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        bridge_streams(input, SharedWriter(Arc::clone(&shared_out)), stream).unwrap();
        let out_bytes = shared_out.lock().unwrap().clone();
        let resp: Value = serde_json::from_slice(&out_bytes).unwrap();
        assert_eq!(resp["id"], 7);
        assert_eq!(resp["result"], json!({}));

        daemon_handle.join().unwrap().unwrap();
        assert!(!socket_path.exists());
        if let Some(root) = socket_path.parent().and_then(|p| p.parent()) {
            let _ = fs::remove_dir_all(root);
        }
    }
}
