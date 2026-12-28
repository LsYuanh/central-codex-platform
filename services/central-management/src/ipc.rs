// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! One bounded request per local connection. There is intentionally no TCP fallback.
use crate::control::Control;
use std::{io, path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};
use zeroize::Zeroizing;

pub const LIMIT: usize = 8192;
#[cfg(windows)]
mod native {
    use super::*;
    use sha2::{Digest, Sha256};
    use tokio::net::windows::named_pipe::{
        ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
    };
    fn name(root: &Path) -> io::Result<String> {
        let path = root.canonicalize()?;
        Ok(format!(
            r"\\.\pipe\yuanzhou-management-{:x}",
            Sha256::digest(path.as_os_str().as_encoded_bytes())
        ))
    }
    fn pipe(name: &str, first: bool) -> io::Result<NamedPipeServer> {
        platform_security::central_secret_store::owner_only_pipe(
            ServerOptions::new()
                .reject_remote_clients(true)
                .first_pipe_instance(first),
            name,
        )
    }
    pub struct Listener(String, NamedPipeServer);
    impl Listener {
        pub fn bind(root: &Path) -> io::Result<Self> {
            let name = name(root)?;
            let first = pipe(&name, true)?;
            Ok(Self(name, first))
        }
        pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
            self.1.connect().await?;
            // Never release the last instance while handing off a connection.
            let next = pipe(&self.0, false)?;
            Ok(std::mem::replace(&mut self.1, next))
        }
    }
    pub async fn connect(root: &Path) -> io::Result<NamedPipeClient> {
        let path = name(root)?;
        loop {
            match ClientOptions::new().open(&path) {
                Err(e) if e.raw_os_error() == Some(231) => {
                    tokio::time::sleep(Duration::from_millis(25)).await
                }
                r => {
                    let peer = r?;
                    platform_security::central_secret_store::verify_pipe_owner(&peer)?;
                    return Ok(peer);
                }
            }
        }
    }
}
#[cfg(unix)]
mod native {
    use super::*;
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    use tokio::net::{UnixListener, UnixStream};
    fn socket(root: &Path) -> std::path::PathBuf {
        root.join("management-owner-v1/control.sock")
    }
    pub struct Listener(UnixListener);
    impl Listener {
        pub fn bind(root: &Path) -> io::Result<Self> {
            // Host owns the exclusive lock in this validated 0700 directory.
            let path = socket(root);
            if let Ok(meta) = path.symlink_metadata() {
                if !meta.file_type().is_socket() {
                    return Err(io::ErrorKind::AlreadyExists.into());
                }
                std::fs::remove_file(&path)?;
            }
            let listener = UnixListener::bind(&path)?;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
            Ok(Self(listener))
        }
        pub async fn accept(&mut self) -> io::Result<UnixStream> {
            let (peer, _) = self.0.accept().await?;
            if peer.peer_cred()?.uid() != unsafe { libc::geteuid() } {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            Ok(peer)
        }
    }
    pub async fn connect(root: &Path) -> io::Result<UnixStream> {
        let peer = UnixStream::connect(socket(root)).await?;
        if peer.peer_cred()?.uid() != unsafe { libc::geteuid() } {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(peer)
    }
}
pub use native::Listener;

async fn read(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<Zeroizing<Vec<u8>>> {
    let n = stream.read_u32().await? as usize;
    if !(1..=LIMIT).contains(&n) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Zeroizing::new(vec![0; n]);
    stream.read_exact(&mut bytes).await?;
    Ok(bytes)
}
async fn write(stream: &mut (impl AsyncWrite + Unpin), data: &[u8]) -> io::Result<()> {
    if data.is_empty() || data.len() > LIMIT {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    stream.write_u32(data.len() as u32).await?;
    stream.write_all(data).await?;
    stream.flush().await
}
pub async fn request(root: &Path, data: &[u8]) -> io::Result<serde_json::Value> {
    let mut client = timeout(Duration::from_secs(3), native::connect(root)).await??;
    timeout(Duration::from_secs(3), write(&mut client, data)).await??;
    let response = timeout(Duration::from_secs(90), read(&mut client)).await??;
    // The Windows pipe server must not disconnect while its reply is buffered.
    let _ = timeout(Duration::from_secs(1), client.write_u8(1)).await;
    serde_json::from_slice(&response).map_err(io::Error::other)
}
pub async fn handle(
    mut client: impl AsyncRead + AsyncWrite + Unpin,
    host: Arc<Control>,
) -> io::Result<()> {
    let data = timeout(Duration::from_secs(3), read(&mut client)).await??;
    // A lost UI connection must not interrupt a dispatched operation.
    let result = tokio::task::spawn_blocking(move || host.local(&data)).await?;
    let reply = match result {
        Ok(value) => serde_json::json!({"ok":true,"result":value}),
        Err(e) => serde_json::json!({"ok":false,"code":e.0}),
    };
    timeout(
        Duration::from_secs(3),
        write(&mut client, &serde_json::to_vec(&reply)?),
    )
    .await??;
    let _ = timeout(Duration::from_secs(1), client.read_u8()).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn rejects_oversized_or_truncated_frames() {
        for packet in [
            &[0u8, 0, 0, 0][..],
            &[0xff, 0xff, 0xff, 0xff],
            &[0, 0, 0, 3, 1],
        ] {
            assert!(read(&mut &packet[..]).await.is_err());
        }
    }
}
