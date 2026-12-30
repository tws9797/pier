//! Translate only the bind source strings. Keeping slices of the original
//! JSON avoids round-tripping arbitrary Docker fields through Value.
use bytes::Bytes;
use serde::Deserialize;
use serde_json::value::RawValue;
use std::{collections::HashMap, future::Future, io, ops::Range, time::Duration};

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Create<'a> {
    #[serde(borrow)]
    host_config: Option<Host<'a>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Host<'a> {
    #[serde(borrow)]
    binds: Option<Vec<&'a RawValue>>,
    #[serde(borrow)]
    mounts: Option<Vec<Mount<'a>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Mount<'a> {
    #[serde(rename = "Type")]
    kind: Option<String>,
    #[serde(borrow)]
    source: Option<&'a RawValue>,
}

struct Edit {
    span: Range<usize>,
    index: usize,
    suffix: String,
}

#[derive(Default)]
struct Batch {
    lines: String,
    indices: HashMap<String, usize>,
    edits: Vec<Edit>,
}

fn invalid() -> io::Error {
    io::Error::other("invalid bind source or wslpath output")
}

impl Batch {
    fn add(&mut self, body: &[u8], raw: &RawValue, short: bool) -> io::Result<()> {
        let Ok(spec) = serde_json::from_str::<String>(raw.get()) else {
            return Ok(());
        };
        // Don't guess whether a Linux path like /c/data refers to a drive.
        // A one-letter volume such as c:/data:ro has no second :/ separator.
        let path = spec.strip_prefix(r"\\?\").unwrap_or(&spec);
        if !matches!(
            path.as_bytes(),
            [b'a'..=b'z' | b'A'..=b'Z', b':', b'/' | b'\\', ..]
        ) {
            return Ok(());
        }
        let (src, suffix) = if short {
            let Some(i) = path[2..].find(":/") else {
                return Ok(());
            };
            path.split_at(2 + i)
        } else {
            (path, "")
        };
        if src.contains(['\0', '\n', '\r']) {
            return Err(invalid());
        }
        let next = self.indices.len();
        let index = *self.indices.entry(src.to_owned()).or_insert_with(|| {
            self.lines.push_str(src);
            self.lines.push('\n');
            next
        });
        // RawValue borrows this exact string token from body, including quotes.
        let start = raw.get().as_ptr() as usize - body.as_ptr() as usize;
        self.edits.push(Edit {
            span: start..start + raw.get().len(),
            index,
            suffix: suffix.to_owned(),
        });
        Ok(())
    }
}

pub(super) async fn translate<F, Fut>(body: Bytes, convert: &F) -> io::Result<Bytes>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = io::Result<String>>,
{
    let Ok(Create {
        host_config: Some(host),
    }) = serde_json::from_slice(&body)
    else {
        return Ok(body); // Docker handles invalid JSON and missing configuration.
    };
    let mut batch = Batch::default();
    for raw in host.binds.unwrap_or_default() {
        batch.add(&body, raw, true)?;
    }
    for mount in host.mounts.unwrap_or_default() {
        if mount.kind.as_deref() == Some("bind") {
            if let Some(raw) = mount.source {
                batch.add(&body, raw, false)?;
            }
        }
    }
    if batch.edits.is_empty() {
        return Ok(body);
    }
    let result = tokio::time::timeout(Duration::from_secs(5), convert(batch.lines)).await??;
    let paths: Vec<_> = result.lines().take(batch.indices.len() + 1).collect();
    if paths.len() != batch.indices.len()
        || !result.ends_with('\n')
        || paths
            .iter()
            .any(|p| !p.starts_with('/') || p.contains(['\0', '\r']))
    {
        return Err(invalid());
    }

    // Binds and Mounts may appear in either order. Apply all edits in one pass.
    batch.edits.sort_unstable_by_key(|e| e.span.start);
    let mut out = Vec::with_capacity(body.len());
    let mut pos = 0;
    for edit in batch.edits {
        out.extend_from_slice(&body[pos..edit.span.start]);
        let source = paths[edit.index];
        if !edit.suffix.is_empty() && source.contains(':') {
            return Err(invalid());
        }
        serde_json::to_writer(&mut out, &(source.to_owned() + &edit.suffix))?;
        if out.len() > 16 * 1024 * 1024 {
            return Err(invalid());
        }
        pos = edit.span.end;
    }
    out.extend_from_slice(&body[pos..]);
    Ok(Bytes::from(out))
}
