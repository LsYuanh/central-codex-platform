// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use crate::control::Control;
pub use platform_security::management_ipc::{LIMIT, Listener, request};
use platform_security::management_ipc::{RESPONSE_LIMIT, read, write};
use std::{io, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite},
    time::timeout,
};
pub async fn handle(
    mut client: impl AsyncRead + AsyncWrite + Unpin,
    host: Arc<Control>,
) -> io::Result<()> {
    let data = timeout(Duration::from_secs(3), read(&mut client, LIMIT)).await??;
    // A lost UI connection must not interrupt a dispatched operation.
    let result = tokio::task::spawn_blocking(move || host.local(&data)).await?;
    let reply = match result {
        Ok(value) => serde_json::json!({"ok":true,"result":value}),
        Err(e) => serde_json::json!({"ok":false,"code":e.0}),
    };
    timeout(
        Duration::from_secs(3),
        write(&mut client, &serde_json::to_vec(&reply)?, RESPONSE_LIMIT),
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
            assert!(read(&mut &packet[..], LIMIT).await.is_err());
        }
    }
}
