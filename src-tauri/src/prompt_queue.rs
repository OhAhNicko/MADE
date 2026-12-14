//! Renewable sleep prevention for an explicitly started prompt queue.
//! Windows associates an execution state with the calling thread. Use one
//! worker for all panes so that releasing one queue cannot release another.
#[cfg(windows)]
mod windows {
    use std::collections::HashMap;
    use std::sync::{mpsc, OnceLock};
    use std::time::{Duration, Instant};

    #[link(name = "kernel32")]
    extern "system" {
        fn SetThreadExecutionState(flags: u32) -> u32;
    }

    const CONTINUOUS: u32 = 0x80000000;
    const SYSTEM_REQUIRED: u32 = 1;
    // Allow background WebView timers to be throttled. Expire a lease if the
    // window disappears without sending the normal cleanup message.
    const TTL: Duration = Duration::from_secs(150);
    type Request = (String, bool, mpsc::Sender<bool>);
    static WORKER: OnceLock<Result<mpsc::Sender<Request>, String>> = OnceLock::new();

    fn update(
        leases: &mut HashMap<String, Instant>,
        request: Option<(String, bool)>,
        now: Instant,
    ) {
        leases.retain(|_, deadline| *deadline > now);
        if let Some((id, active)) = request {
            if active {
                leases.insert(id, now + TTL);
            } else {
                leases.remove(&id);
            }
        }
    }

    fn worker(rx: mpsc::Receiver<Request>) {
        let mut leases = HashMap::new();
        let mut held = false;
        loop {
            let request = match rx.recv_timeout(Duration::from_secs(10)) {
                Ok(req) => Some(req),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            };
            let mut reply = None;
            let change = request.map(|(id, active, tx)| {
                reply = Some(tx);
                (id, active)
            });
            update(&mut leases, change, Instant::now());
            let want = !leases.is_empty();
            if held != want {
                let flags = CONTINUOUS | if want { SYSTEM_REQUIRED } else { 0 };
                // No display requirement. The screen may still lock or turn off.
                if unsafe { SetThreadExecutionState(flags) } != 0 {
                    held = want;
                }
            }
            if let Some(tx) = reply {
                let _ = tx.send(held == want);
            }
        }
    }

    pub fn renew(id: String, active: bool) -> Result<bool, String> {
        let tx = WORKER.get_or_init(|| {
            let (tx, rx) = mpsc::channel();
            std::thread::Builder::new()
                .name("prompt-queue-power".into())
                .spawn(move || worker(rx))
                .map(|_| tx)
                .map_err(|e| e.to_string())
        });
        let (reply, result) = mpsc::channel();
        tx.as_ref()
            .map_err(Clone::clone)?
            .send((id, active, reply))
            .map_err(|e| e.to_string())?;
        result
            .recv_timeout(Duration::from_secs(2))
            .map_err(|e| e.to_string())
    }

    #[test]
    fn windows_accepts_a_short_lived_execution_state() {
        let id = uuid::Uuid::new_v4().to_string();
        let acquired = renew(id.clone(), true);
        let released = renew(id, false);
        assert_eq!(acquired, Ok(true));
        assert_eq!(released, Ok(true));
    }

    #[test]
    fn releasing_one_pane_keeps_the_other_awake_until_expiry() {
        let now = Instant::now();
        let mut leases = HashMap::new();
        for id in ["a", "b"] {
            update(&mut leases, Some((id.into(), true)), now);
        }
        update(&mut leases, Some(("a".into(), false)), now);
        assert_eq!(leases.len(), 1);
        update(&mut leases, Some(("b".into(), true)), now + TTL / 2);
        update(&mut leases, None, now + TTL);
        assert!(leases.contains_key("b"));
        update(&mut leases, None, now + TTL * 2);
        assert!(leases.is_empty());
    }
}

#[tauri::command]
pub async fn prompt_queue_awake(id: String, active: bool) -> Result<bool, String> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err("Invalid run id".into());
    }
    #[cfg(windows)]
    return windows::renew(id, active);
    #[cfg(not(windows))]
    Ok(!active)
}
