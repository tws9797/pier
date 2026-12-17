//! Exposes the WSL Docker socket as a Windows named pipe so `docker.exe`,
//! Compose and editors on the Windows side can use the engine:
//!
//!   docker context create pier --docker "host=npipe:////./pipe/pier_docker"
//!   docker context use pier

use std::sync::Arc;

use crate::engine::Engine;

pub const PIPE_NAME: &str = r"\\.\pipe\pier_docker";

/// Every instance, including replacements, gets the same local-user-only policy.
/// The server also needs the right to create the next instance under this SID.
#[cfg(windows)]
fn create_pipe(name: &str, first: bool) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    use std::io::Error;
    use std::mem::{size_of, size_of_val};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows_sys::Win32::{
        Foundation::GENERIC_ALL,
        Security::{
            AddAccessAllowedAce, GetTokenInformation, InitializeAcl, InitializeSecurityDescriptor,
            SetSecurityDescriptorDacl, TokenUser, ACCESS_ALLOWED_ACE, ACL, ACL_REVISION,
            SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR, SECURITY_MAX_SID_SIZE, TOKEN_QUERY, TOKEN_USER,
        },
        System::{SystemServices::SECURITY_DESCRIPTOR_REVISION, Threading::{GetCurrentProcess, OpenProcessToken}},
    };

    // TOKEN_USER is followed by its variable-length SID. Both buffers must
    // be aligned for Win32 and remain live through CreateNamedPipe.
    const SID_BYTES: usize = SECURITY_MAX_SID_SIZE as usize;
    let mut user = [0usize; (size_of::<TOKEN_USER>() + SID_BYTES).div_ceil(size_of::<usize>())];
    let mut storage = [0u32; (size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() + SID_BYTES).div_ceil(4)];
    let acl = storage.as_mut_ptr().cast::<ACL>();
    let mut descriptor = SECURITY_DESCRIPTOR::default();
    let sd = std::ptr::from_mut(&mut descriptor).cast();
    let mut handle = std::ptr::null_mut();
    let mut len = 0;
    // SAFETY: OpenProcessToken transfers ownership on success. The pointers
    // refer to the stack buffers above, used synchronously and never retained.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut handle) == 0 {
            return Err(Error::last_os_error());
        }
        let token = OwnedHandle::from_raw_handle(handle);
        let info = user.as_mut_ptr().cast::<TOKEN_USER>();
        if GetTokenInformation(token.as_raw_handle(), TokenUser, info.cast(), size_of_val(&user) as u32, &mut len) == 0
            || InitializeAcl(acl, size_of_val(&storage) as u32, ACL_REVISION) == 0
            || AddAccessAllowedAce(acl, ACL_REVISION, GENERIC_ALL, (*info).User.Sid) == 0
            || InitializeSecurityDescriptor(sd, SECURITY_DESCRIPTOR_REVISION) == 0
            || SetSecurityDescriptorDacl(sd, 1, acl, 0) == 0
        {
            return Err(Error::last_os_error());
        }
        let mut attrs = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(name, std::ptr::from_mut(&mut attrs).cast())
    }
}

#[cfg(windows)]
pub async fn run(engine: Arc<Engine>) {
    let mut server = match create_pipe(PIPE_NAME, true) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("bridge: could not create {PIPE_NAME}: {e}");
            return;
        }
    };

    loop {
        if server.connect().await.is_err() {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            continue;
        }
        let client = server;
        server = match create_pipe(PIPE_NAME, false) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("bridge: could not re-create pipe: {e}");
                return;
            }
        };

        let Ok(distro) = engine.distro() else { continue };
        let engine = engine.clone();
        tokio::spawn(async move {
            // A connected tool keeps the engine awake, and wakes it first if
            // Pier had let it go while idle.
            // Registering first means the idle monitor either sees this
            // connection or has already put the engine to sleep, in which
            // case `wake` returns only once it is back.
            // The connection is for `distro` from here to its end, whatever
            // gets selected meanwhile; it counts as use of that distro only.
            engine.connected(&distro);
            // After a deliberate stop the connection is closed unanswered:
            // relaying it would start wsl.exe in the distro, boot it again
            // and undo a "shut down the distro" the user asked for. The tool
            // sees the same thing as with no engine at all.
            if engine.wake(&distro).await {
                relay(&distro, client).await;
            }
            engine.disconnected(&distro);
        });
    }
}

#[cfg(windows)]
async fn relay(distro: &str, client: tokio::net::windows::named_pipe::NamedPipeServer) {
    let Ok(mut relay) = crate::wsl::bridge_relay(distro) else { return };
    let (Some(mut from_engine), Some(mut to_engine)) = (relay.stdout.take(), relay.stdin.take()) else {
        return;
    };
    let (mut from_client, mut to_client) = tokio::io::split(client);
    // Named pipes have no half-close, so the connection is over as soon as
    // either side is.
    tokio::select! {
        _ = tokio::io::copy(&mut from_client, &mut to_engine) => {}
        _ = tokio::io::copy(&mut from_engine, &mut to_client) => {}
    }
    drop(relay); // ends wsl.exe and its helper, so nothing is left holding the distro
}

#[cfg(not(windows))]
pub async fn run(_engine: Arc<Engine>) {}

#[cfg(all(test, windows))]
#[tokio::test]
async fn current_user_can_use_the_first_and_next_pipe() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::ClientOptions;
    let name = format!(r"\\.\pipe\pier-test-{}", std::process::id());
    let mut first = create_pipe(&name, true).unwrap();
    let mut a = ClientOptions::new().open(&name).unwrap();
    first.connect().await.unwrap();
    let mut next = create_pipe(&name, false).unwrap();
    let mut b = ClientOptions::new().open(&name).unwrap();
    next.connect().await.unwrap();
    for (client, server) in [(&mut a, &mut first), (&mut b, &mut next)] {
        client.write_u8(42).await.unwrap();
        assert_eq!(server.read_u8().await.unwrap(), 42);
        server.write_u8(7).await.unwrap();
        assert_eq!(client.read_u8().await.unwrap(), 7);
    }
}
