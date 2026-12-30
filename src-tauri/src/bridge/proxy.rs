//! One HTTP/1 connection on each side of the pipe. Hyper handles keep-alive,
//! chunking and 100-continue. Only a container create needs its body buffered.
use bytes::Bytes;
use http_body_util::{BodyExt, Either, Full, Limited};
use hyper::{
    body::{Body as _, Incoming},
    client::conn::http1::SendRequest,
    header,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use std::{
    future::{poll_fn, Future},
    io,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite},
    sync::Mutex,
};

type Body = Either<Incoming, Full<Bytes>>;
const MAX_CREATE: usize = 8 * 1024 * 1024;
const TOO_LARGE: &str = "Pier accepts container configuration up to 8 MiB.";

fn is_create(req: &Request<Incoming>) -> bool {
    if req.method() != Method::POST {
        return false;
    }
    let Some(prefix) = req.uri().path().strip_suffix("/containers/create") else {
        return false;
    };
    prefix.is_empty()
        || prefix
            .strip_prefix("/v")
            .and_then(|v| v.split_once('.'))
            .is_some_and(|(major, minor)| {
                [major, minor]
                    .iter()
                    .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            })
}

fn error(status: StatusCode, message: &str) -> Response<Body> {
    let body = serde_json::json!({"message": message}).to_string();
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONNECTION, "close")
        .body(Either::Right(Full::new(Bytes::from(body))))
        .unwrap()
}

async fn request<F, Fut>(
    req: Request<Incoming>,
    sender: &Mutex<SendRequest<Body>>,
    upgraded: &AtomicBool,
    convert: &F,
) -> Result<Response<Body>, hyper::Error>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = io::Result<String>>,
{
    let create = is_create(&req);
    let (mut head, body) = req.into_parts();
    // Hyper answers 100-continue on the client side as it starts reading.
    head.headers.remove(header::EXPECT);
    let body = if create {
        if body.size_hint().lower() > MAX_CREATE as u64 {
            return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, TOO_LARGE));
        }
        let read = Limited::new(body, MAX_CREATE).collect();
        let bytes = match tokio::time::timeout(Duration::from_secs(30), read).await {
            Ok(Ok(body)) => body.to_bytes(),
            Err(_) => {
                return Ok(error(
                    StatusCode::REQUEST_TIMEOUT,
                    "Pier timed out reading container configuration.",
                ))
            }
            Ok(Err(e)) if e.is::<http_body_util::LengthLimitError>() => {
                return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, TOO_LARGE))
            }
            Ok(Err(_)) => {
                return Ok(error(
                    StatusCode::BAD_REQUEST,
                    "Incomplete Docker create request.",
                ))
            }
        };
        let Ok(bytes) = super::mounts::translate(bytes, convert).await else {
            return Ok(error(StatusCode::BAD_REQUEST,
                "Pier could not translate a Windows bind mount. Check that its drive is mounted in the selected WSL distro and wslpath is available."));
        };
        head.headers.remove(header::TRANSFER_ENCODING);
        head.headers.remove(header::TRAILER);
        head.headers
            .insert(header::CONTENT_LENGTH, bytes.len().into());
        Either::Right(Full::new(bytes))
    } else {
        Either::Left(body)
    };
    let mut sender = sender.lock().await;
    sender.ready().await?;
    let response = sender.send_request(Request::from_parts(head, body)).await?;
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        upgraded.store(true, Ordering::Relaxed);
    }
    Ok(response.map(Either::Left))
}

pub(super) async fn serve<C, R, W, F, Fut>(
    client: C,
    from_engine: R,
    to_engine: W,
    convert: F,
) -> Result<(), hyper::Error>
where
    C: AsyncRead + AsyncWrite + Unpin,
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
    F: Fn(String) -> Fut,
    Fut: Future<Output = io::Result<String>>,
{
    let io = TokioIo::new(tokio::io::join(from_engine, to_engine));
    let (sender, conn) = hyper::client::conn::http1::Builder::new()
        .preserve_header_case(true)
        .handshake(io)
        .await?;
    let sender = Mutex::new(sender);
    let upgraded = AtomicBool::new(false);
    let service = service_fn(|req| Box::pin(request(req, &sender, &upgraded, &convert)));
    let mut server = hyper::server::conn::http1::Builder::new()
        .preserve_header_case(true)
        .auto_date_header(false)
        .serve_connection(TokioIo::new(client), service);

    // Drive both halves in this task. A cancelled client must also drop the
    // WSL relay, even when Docker is waiting silently on a log/event stream.
    let engine = conn.without_shutdown();
    tokio::pin!(engine);
    let upstream = tokio::select! {
        done = poll_fn(|cx| server.poll_without_shutdown(cx)) => {
            done?;
            if !upgraded.load(Ordering::Relaxed) {return Ok(())}
            engine.await?
        }
        done = &mut engine => {
            let parts = done?;
            // Flush the last response even if Docker closed immediately.
            std::pin::Pin::new(&mut server).graceful_shutdown();
            poll_fn(|cx| server.poll_without_shutdown(cx)).await?;
            if !upgraded.load(Ordering::Relaxed) {return Ok(())}
            parts
        }
    };

    // exec / attach / BuildKit switch to a raw stream after HTTP 101.
    // Both HTTP parsers may have read ahead into the first binary frame.
    let downstream = server.into_parts();
    let (stdout, stdin) = upstream.io.into_inner().into_inner();
    super::forward(
        downstream.io.into_inner(),
        downstream.read_buf,
        upstream.read_buf.as_ref().chain(stdout),
        stdin,
    )
    .await;
    Ok(())
}
