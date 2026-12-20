//! One trial in scripts/compare-engines.ps1. Uses the real Windows pipe,
//! Docker events socket, idle checks and WSL backend. No desktop is needed.
use super::*;
use http_body_util::BodyExt;
use std::sync::Arc;
use tokio::process::Command;
use tokio::time::{sleep, timeout};

async fn cli(args: &[&str]) -> String {
    let mut docker = Command::new("docker.exe");
    if std::env::var_os("PIER_TEST_MANAGED").is_some() {
        docker.args(["--context", "pier"]);
    } else {
        docker.args(["--host", "npipe:////./pipe/pier_docker"]);
    }
    let output = timeout(
        Duration::from_secs(80),
        docker
            .args(args)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("Windows Docker CLI timed out")
    .unwrap();
    assert!(
        output.status.success(),
        "{args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

async fn measure_command(label: &str) {
    let start = Instant::now();
    assert_eq!(cli(&["ps", "-q"]).await, "");
    println!("PIER_BENCH {label}_ms={}", start.elapsed().as_millis());
}

async fn sample(phase: &str) {
    let result = Command::new("pwsh.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-File",
            "../scripts/sample-wsl.ps1",
            phase,
        ])
        .status()
        .await
        .unwrap();
    assert!(result.success(), "host sampling failed");
}

#[tokio::test]
#[ignore = "only scripts/compare-engines.ps1 on a new hosted Windows VM"]
async fn measure() {
    assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
    assert_eq!(std::env::var("PIER_RUNNER").as_deref(), Ok("github-hosted"));
    let distro = std::env::var("PIER_BENCH_DISTRO").unwrap();
    assert!(matches!(
        distro.as_str(),
        "pier-engine" | "pier-debian-bench"
    ));
    let round: u32 = std::env::var("PIER_BENCH_ROUND").unwrap().parse().unwrap();
    let engine = Arc::new(Engine::new(Some(distro.clone())));
    engine.sleeping.store(true, Ordering::Relaxed);
    let bridge = tokio::spawn(crate::bridge::run(engine.clone()));
    sleep(Duration::from_millis(250)).await;
    assert!(!bridge.is_finished());
    measure_command("cold").await;
    assert!(engine.holds(&distro));
    if round > 2 {
        return;
    }

    let mut stream = docker::send(&distro, Method::GET, "/events", None)
        .await
        .unwrap();
    assert!(stream.response.status().is_success());
    let target = engine.target().unwrap();
    assert!(engine.events_connected(&target));
    sleep(Duration::from_secs(3)).await;
    measure_command("warm").await;
    sample("ready").await;
    let id = cli(&[
        "run",
        "--network",
        "none",
        "-d",
        "pier-bench:local",
        "sh",
        "-ec",
        "dd if=/dev/zero of=/dev/shm/work bs=1M count=32 && exec sleep 120",
    ])
    .await;
    assert_eq!(id.len(), 64);
    engine.window_closed();
    let idle = Duration::from_secs(5);
    sleep(idle).await;
    engine.idle_step(idle).await;
    assert!(!engine.is_asleep() && engine.running_now() == 1);
    sample("busy").await;
    let guest = wsl::run_root(
        &distro,
        r#"set -e
awk '/^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} END {print "guest_used_kib=" t-a}' /proc/meminfo
ps -C dockerd,containerd -o rss= | awk '{s+=$1} END {print "daemon_rss_kib=" s}'
docker exec "$(docker ps -q)" wc -c /dev/shm/work"#,
    )
    .await
    .unwrap();
    assert!(guest.contains("33554432"));
    println!("PIER_BENCH {}", guest.replace('\n', " "));
    cli(&["stop", "-t", "1", &id]).await;
    cli(&["rm", &id]).await;
    // Forward the real exit event, including a line split across frames.
    timeout(Duration::from_secs(10), async {
        let mut pending = Vec::new();
        let body = stream.response.body_mut();
        while let Some(Ok(frame)) = body.frame().await {
            let Some(bytes) = frame.data_ref() else {
                continue;
            };
            pending.extend_from_slice(bytes);
            while let Some(n) = pending.iter().position(|&b| b == b'\n') {
                let line = pending.drain(..=n).collect::<Vec<_>>();
                let event: serde_json::Value = serde_json::from_slice(&line).unwrap();
                if event["Action"] == "die" && event["Actor"]["ID"] == id {
                    engine.container_event(&target, "die");
                    return;
                }
            }
        }
        panic!("lost the Docker event stream");
    })
    .await
    .expect("no exit event");
    // A stale nonzero count first needs a recount. Use the normal monitor
    // so it can confirm zero again at the idle deadline.
    let began = Instant::now();
    tokio::select! {
        _ = engine.watch_selected(idle, Duration::from_secs(1)) => unreachable!(),
        _ = sleep(Duration::from_secs(35)) => panic!("idle timeout: running={} connections={}", engine.running_now(), engine.connections()),
        _ = async {
            while !engine.is_asleep() || engine.holds(&distro) {
                sleep(Duration::from_millis(50)).await;
            }
        } => {}
    }
    println!("PIER_BENCH idle_ms={}", began.elapsed().as_millis());
    assert!(engine.is_asleep() && !engine.holds(&distro));
    drop(stream);
    // Do not open any Linux session until the observation period ends.
    sample("released").await;
    measure_command("post_idle").await;
    assert!(engine.holds(&distro));
}
