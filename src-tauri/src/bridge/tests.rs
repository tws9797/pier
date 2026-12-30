use super::{mounts, proxy};
use bytes::Bytes;
use std::{cell::Cell, future::Future, io, time::Duration};
use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt, DuplexStream};

#[tokio::test]
async fn only_bind_sources_change_and_each_path_is_sent_once() {
    let json = r#"{
      "Cmd":["C:\\src"], "Unknown":1.234567890123456789e-12,
      "HostConfig":{
        "Mounts":[{"Type":"bind","Source":"C:\\src","Target":"/app","ReadOnly":true},
                  {"Type":"volume","Source":"C:\\src"},{"Type":"tmpfs"},
                  {"Type":"bind","Source":"d:/空 格/$cash"}],
        "Binds":["C:\\src:/a:ro,z","C:\\src:/b","data:/a:rw","c:/one:ro",
                 "/c/src:/c","/mnt/d/data:/d","/var/run/docker.sock:/sock"]
      }
    }"#;
    let calls = Cell::new(0);
    let result = mounts::translate(Bytes::from_static(json.as_bytes()), &|paths| {
        calls.set(calls.get() + 1);
        assert_eq!(paths, "C:\\src\nd:/空 格/$cash\n");
        async { Ok("/drives/c/src\n/drives/d/空 格/$cash\n".into()) }
    })
    .await
    .unwrap();
    assert_eq!(calls.get(), 1);
    let expected = json
        .replace(
            r#""bind","Source":"C:\\src"#,
            r#""bind","Source":"/drives/c/src"#,
        )
        .replace("d:/空", "/drives/d/空")
        .replace(r"C:\\src:/", "/drives/c/src:/");
    assert_eq!(result, expected);
}

#[tokio::test]
async fn linux_paths_null_fields_and_named_volumes_never_launch_wsl() {
    for json in [
        r#"{"Image":"foo"}"#,
        r#"{"HostConfig":{"Binds":null,"Mounts":null}}"#,
        r#"{"HostConfig":{"Binds":["db:/db","c:/a","c:/a:ro","/app:/app:rw","/data"]}}"#,
        r#"{"HostConfig":{"Mounts":[{"Type":"bind","Source":"/c/dev"},{"Type":"volume","Source":"v"}]}}"#,
        r#"{"HostConfig":{"Binds":["\\\\wsl.localhost\\Other\\dir:/x"]}}"#,
        r#"{"HostConfig":{"Binds":["C:\\x:/app"]}"#,
    ] {
        let input = Bytes::from_static(json.as_bytes());
        let out = mounts::translate(input.clone(), &|_| async {
            panic!("unexpected conversion")
        })
        .await
        .unwrap();
        assert_eq!(input.as_ptr(), out.as_ptr());
    }
}

#[tokio::test]
async fn failed_or_ambiguous_translation_never_partially_rewrites() {
    let input = Bytes::from_static(br#"{"HostConfig":{"Binds":["C:/a:/app","D:/b:/logs"]}}"#);
    for output in [
        "/a\n",
        "/a\n/b\n/c\n",
        "/a\nrelative\n",
        "/a\n/b",
        "/a\n/b:c\n",
    ] {
        assert!(
            mounts::translate(input.clone(), &|_| async { Ok(output.to_owned()) })
                .await
                .is_err()
        );
    }
    for invalid in [r"\n", r"\r", r"\u0000"] {
        let input = format!(r#"{{"HostConfig":{{"Binds":["C:/a{invalid}D:/b:/app"]}}}}"#);
        assert!(mounts::translate(input.into(), &|_| async {
            panic!("must not send embedded delimiter")
        })
        .await
        .is_err());
    }
}

// Exercise the actual HTTP relay without WSL or a daemon. Bound the entire
// interaction so a framing or flow-control regression fails rather than hangs.
async fn exchange<F: Future<Output = ()>>(
    scenario: impl FnOnce(DuplexStream, DuplexStream) -> F,
) -> Result<(), hyper::Error> {
    let (client, pipe) = duplex(4096);
    let (socket, docker) = duplex(4096);
    let (rx, tx) = tokio::io::split(socket);
    let proxy = proxy::serve(pipe, rx, tx, |paths| async move {
        match paths.as_str() {
            "C:/work\n" => Ok("/mnt/c/work\n".to_string()),
            "Z:/missing\n" => Err(io::Error::other("translation failed")),
            other => panic!("unexpected wslpath input {other:?}"),
        }
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        let (_, result) = tokio::join!(scenario(client, docker), proxy);
        result
    })
    .await
    .expect("bridge did not drain or disconnect")
}

async fn headers(s: &mut DuplexStream) -> String {
    let mut bytes = vec![];
    while !bytes.ends_with(b"\r\n\r\n") {
        bytes.push(s.read_u8().await.unwrap());
    }
    String::from_utf8(bytes).unwrap().to_lowercase()
}

const OK: &[u8] = b"HTTP/1.1 204 No Content\r\n\r\n";

#[tokio::test]
async fn other_endpoints_keep_identical_json_and_docker_errors() {
    exchange(|mut client, mut docker| async move {
        let body = br#"{"HostConfig":{"Binds":["C:/ignored:/app"]}}"#;
        let request = format!(
            "POST /v1.52/containers/id/update HTTP/1.1\r\nHost: docker\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        client.write_all(request.as_bytes()).await.unwrap();
        client.write_all(body).await.unwrap();
        assert!(headers(&mut docker).await.contains("/containers/id/update"));
        let mut input = vec![0; body.len()];
        docker.read_exact(&mut input).await.unwrap();
        assert_eq!(&input, body);
        docker.write_all(b"HTTP/1.1 409 Conflict\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbusy").await.unwrap();
        drop(docker);
        assert!(headers(&mut client).await.starts_with("http/1.1 409"));
        let mut output = String::new();
        client.read_to_string(&mut output).await.unwrap();
        assert_eq!(output, "busy");
    }).await.unwrap();
}

#[tokio::test]
async fn interrupted_create_is_never_forwarded() {
    let result = exchange(|mut client, mut docker| async move {
        let partial = b"POST /containers/create HTTP/1.1\r\nHost: docker\r\n\
            Content-Length: 1000\r\n\r\n{}";
        client.write_all(partial).await.unwrap();
        drop(client);
        assert_eq!(docker.read(&mut [0]).await.unwrap(), 0);
    })
    .await;
    assert!(result.is_err());
}

#[tokio::test]
async fn keep_alive_chunked_create_expect_continue_and_next_request() {
    exchange(|mut client, mut docker| async move {
        client
            .write_all(b"HEAD /_ping HTTP/1.1\r\nHost: docker\r\n\r\n")
            .await
            .unwrap();
        assert!(headers(&mut docker).await.starts_with("head /_ping "));
        docker.write_all(OK).await.unwrap();
        assert!(headers(&mut client).await.starts_with("http/1.1 204"));

        let body = r#"{"HostConfig":{"Binds":["C:/work:/app:ro"]}}"#;
        let expected = body.replace("C:/work", "/mnt/c/work");
        let request = b"POST /v1.52/containers/create?name=foo HTTP/1.1\r\nHost: docker\r\n\
            Transfer-Encoding: chunked\r\nExpect: 100-continue\r\n\r\n";
        client.write_all(request).await.unwrap();
        assert!(headers(&mut client).await.starts_with("http/1.1 100"));
        for part in body.as_bytes().chunks(7) {
            client
                .write_all(format!("{:x}\r\n", part.len()).as_bytes())
                .await
                .unwrap();
            client.write_all(part).await.unwrap();
            client.write_all(b"\r\n").await.unwrap();
        }
        client
            .write_all(b"0\r\n\r\nGET /version HTTP/1.1\r\nHost: docker\r\n\r\n")
            .await
            .unwrap();
        let h = headers(&mut docker).await;
        assert!(h.starts_with("post /v1.52/containers/create?name=foo "));
        assert!(h.contains(&format!("content-length: {}\r\n", expected.len())));
        assert!(!h.contains("transfer-encoding") && !h.contains("expect:"));
        let mut buf = vec![0; expected.len()];
        docker.read_exact(&mut buf).await.unwrap();
        assert_eq!(buf, expected.as_bytes());
        docker.write_all(OK).await.unwrap();
        assert!(headers(&mut client).await.starts_with("http/1.1 204"));
        assert!(headers(&mut docker).await.starts_with("get /version "));
        docker.write_all(OK).await.unwrap();
        assert!(headers(&mut client).await.starts_with("http/1.1 204"));
        drop(client);
        assert_eq!(docker.read(&mut buf).await.unwrap(), 0);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn errors_are_docker_json_and_no_create_reaches_docker() {
    for (len, body, code) in [
        (9 * 1024 * 1024, "", 413),
        (0, r#"{"HostConfig":{"Binds":["Z:/missing:/a"]}}"#, 400),
    ] {
        exchange(|mut client, mut docker| async move {
            let req = format!(
                "POST /containers/create HTTP/1.1\r\nHost: docker\r\nContent-Length: {}\r\n\r\n{}",
                len.max(body.len()),
                body
            );
            client.write_all(req.as_bytes()).await.unwrap();
            let h = headers(&mut client).await;
            assert!(h.starts_with(&format!("http/1.1 {code}")), "{h}");
            let mut msg = String::new();
            client.read_to_string(&mut msg).await.unwrap();
            let error: serde_json::Value = serde_json::from_str(&msg).unwrap();
            assert!(error["message"].as_str().unwrap().contains("Pier"));
            assert_eq!(docker.read(&mut [0]).await.unwrap(), 0);
        })
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn large_upload_and_live_response_flow_without_waiting_for_eof() {
    let result = exchange(|mut client, mut docker| async move {
        client
            .write_all(b"POST /build HTTP/1.1\r\nHost: docker\r\nContent-Length: 9437184\r\n\r\n")
            .await
            .unwrap();
        assert!(headers(&mut docker).await.starts_with("post /build "));
        // Each block has to leave the proxy before the next one arrives.
        let data = vec![0xfe; 16 * 1024];
        let mut bytes = vec![0; data.len()];
        for _ in 0..576 {
            let (w, r) = tokio::join!(client.write_all(&data), docker.read_exact(&mut bytes));
            w.unwrap();
            r.unwrap();
            assert_eq!(bytes, data);
        }
        docker
            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nlive\r\n")
            .await
            .unwrap();
        assert!(headers(&mut client).await.starts_with("http/1.1 200"));
        let mut first = [0; 9];
        client.read_exact(&mut first).await.unwrap();
        assert_eq!(&first, b"4\r\nlive\r\n");
        // Cancel before the zero chunk. Hyper reports the unfinished HTTP
        // response, and the upstream socket must already have closed.
        drop(client);
        assert_eq!(docker.read(&mut [0]).await.unwrap(), 0);
    })
    .await;
    assert!(result.unwrap_err().is_incomplete_message());
}

#[tokio::test]
async fn upgrade_preserves_early_binary_frames_in_both_directions() {
    exchange(|mut client, mut docker| async move {
        let request = b"POST /exec/id/start HTTP/1.1\r\nHost: docker\r\n\
            Connection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n\x00\xffabc";
        client.write_all(request).await.unwrap();
        assert!(headers(&mut docker).await.contains("upgrade: tcp"));
        let response = b"HTTP/1.1 101 Switching Protocols\r\n\
            Connection: Upgrade\r\nUpgrade: tcp\r\n\r\n\xff\x00xyz";
        docker.write_all(response).await.unwrap();
        assert!(headers(&mut client).await.starts_with("http/1.1 101"));
        let mut buf = [0; 5];
        docker.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"\x00\xffabc");
        client.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"\xff\x00xyz");
    })
    .await
    .unwrap();
}
