// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Append-only raw PTY output. No terminal bytes are copied into diagnostics.
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    sync::Mutex,
};
use tokio::sync::watch;

pub const PAGE_BYTES: usize = 64 * 1024;

struct FileState {
    file: File,
    length: u64,
}

pub struct Log(Mutex<FileState>);

impl Log {
    pub fn new() -> Result<Self, String> {
        // Anonymous on Unix, delete-on-close on Windows, including Agent exit.
        let file = tempfile::tempfile().map_err(|_| "TERMINAL_LOG_CREATE_FAILED")?;
        Ok(Self(Mutex::new(FileState { file, length: 0 })))
    }

    pub fn len(&self) -> u64 {
        self.0.lock().unwrap().length
    }

    pub fn append(&self, bytes: &[u8]) -> std::io::Result<()> {
        let mut log = self.0.lock().unwrap();
        let offset = log.length;
        log.file.seek(SeekFrom::Start(offset))?;
        log.file.write_all(bytes)?;
        log.length += bytes.len() as u64;
        Ok(())
    }

    pub fn read(&self, offset: u64, limit: usize) -> Result<Vec<u8>, String> {
        let mut log = self.0.lock().unwrap();
        let remaining = log
            .length
            .checked_sub(offset)
            .ok_or("TERMINAL_INVALID_OFFSET")?;
        let mut bytes = vec![0; remaining.min(limit.min(PAGE_BYTES) as u64) as usize];
        log.file
            .seek(SeekFrom::Start(offset))
            .and_then(|_| log.file.read_exact(&mut bytes))
            .map_err(|_| "TERMINAL_LOG_READ_FAILED")?;
        Ok(bytes)
    }

    pub fn export(
        &self,
        root: &Path,
        raw: &str,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value, String> {
        crate::outputs::validate_path(raw)?;
        let dst = root.join(raw);
        let parent = dst.parent().ok_or("TERMINAL_INVALID_PATH")?;
        let total = self.len();
        let mut offset = 0;
        // Publish a point-in-time snapshot only once all bytes have made it
        // to disk. Release the PTY lock between blocks so output can continue.
        let mut staged =
            tempfile::NamedTempFile::new_in(parent).map_err(|_| "TERMINAL_LOG_EXPORT_FAILED")?;
        while offset < total {
            if *cancel.borrow() {
                return Err("TERMINAL_CANCELLED".into());
            }
            let bytes = self.read(offset, (total - offset).min(PAGE_BYTES as u64) as usize)?;
            staged
                .write_all(&bytes)
                .map_err(|_| "TERMINAL_LOG_EXPORT_FAILED")?;
            offset += bytes.len() as u64;
        }
        staged
            .as_file()
            .sync_all()
            .map_err(|_| "TERMINAL_LOG_EXPORT_FAILED")?;
        if *cancel.borrow() {
            return Err("TERMINAL_CANCELLED".into());
        }
        staged.persist_noclobber(&dst).map_err(|e| {
            if e.error.kind() == std::io::ErrorKind::AlreadyExists {
                "TERMINAL_DESTINATION_EXISTS"
            } else {
                "TERMINAL_LOG_EXPORT_FAILED"
            }
        })?;
        Ok(json!({"path":crate::outputs::display_path(&dst), "bytes":total, "source":"client"}))
    }
}
