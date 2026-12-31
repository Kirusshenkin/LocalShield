//! localshield-native: один процесс — один запрос.
//!
//! stdin: одна строка JSON (до 64 КиБ), stdout: одна строка JSON (до 4 МиБ), затем выход.
//! Аргументы и окружение не читаются, stderr не часть контракта. Паника даёт `internal`.
#![forbid(unsafe_code)]

mod ext;
mod proto;
mod scan;

use std::io::{self, Read, Write};
use std::panic::{self, UnwindSafe};

/// Читает stdin до EOF, но не больше лимита. Превышение лимита или ошибка чтения — `None`.
fn read_request() -> Option<Vec<u8>> {
    let mut buf = Vec::with_capacity(1024);
    let cap = proto::MAX_REQUEST as u64 + 1;
    io::stdin().lock().take(cap).read_to_end(&mut buf).ok()?;
    if buf.len() > proto::MAX_REQUEST {
        return None;
    }
    Some(buf)
}

/// Выполняет обработчик, превращая панику в ответ `internal`.
fn guarded<F: FnOnce() -> String + UnwindSafe>(f: F) -> String {
    panic::catch_unwind(f).unwrap_or_else(|_| proto::failure(proto::Code::Internal))
}

fn main() {
    // Сообщение паники не нужно: ответ всё равно `internal`, stderr не часть контракта.
    panic::set_hook(Box::new(|_| {}));
    let request = read_request();
    let response = guarded(|| proto::respond(request.as_deref()));
    let mut out = io::stdout().lock();
    let _ = out.write_all(response.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panic_becomes_internal() {
        let prev = panic::take_hook();
        panic::set_hook(Box::new(|_| {}));
        let out = guarded(|| panic!("boom"));
        panic::set_hook(prev);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v, serde_json::json!({"v": 1, "ok": false, "error": "internal"}));
    }

    #[test]
    fn normal_result_passes_through() {
        assert_eq!(guarded(|| "x".to_string()), "x");
    }
}
