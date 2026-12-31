//! Чтение настройки «показывать расширения файлов». Порт `read` и `extState` из core.cjs.
//!
//! Без оболочки: одна системная утилита по фиксированному абсолютному пути с константными
//! аргументами, тайм-аут 10 секунд. Ввод пользователя в аргументы не попадает.
//! Ничего не знает про stdin/stdout протокола.

use std::io::{self, Read};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

/// Тайм-аут утилиты.
pub const TIMEOUT: Duration = Duration::from_secs(10);
/// Сколько вывода утилиты сохраняем; остальное вычитывается и отбрасывается.
const MAX_CAPTURE: u64 = 64 * 1024;
const POLL: Duration = Duration::from_millis(5);

/// Windows: фиксированный путь (окружение не читается, `SystemRoot` не используется).
const REG: &str = r"C:\Windows\System32\reg.exe";
const REG_ARGS: [&str; 4] = [
    "query",
    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced",
    "/v",
    "HideFileExt",
];
/// macOS.
const DEFAULTS: &str = "/usr/bin/defaults";
const DEFAULTS_ARGS: [&str; 3] = ["read", "NSGlobalDomain", "AppleShowAllExtensions"];
const MAC_KEY: &str = "AppleShowAllExtensions";

/// Состояние настройки.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtState {
    Shown,
    Hidden,
    Unset,
    Unknown,
}

impl ExtState {
    pub fn as_str(self) -> &'static str {
        match self {
            ExtState::Shown => "shown",
            ExtState::Hidden => "hidden",
            ExtState::Unset => "unset",
            ExtState::Unknown => "unknown",
        }
    }
}

/// Результат утилиты, завершившейся сама (не по тайм-ауту). `out`/`err` обрезаны по краям.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Output {
    pub ok: bool,
    pub out: String,
    pub err: String,
}

type Classify = fn(&Output) -> ExtState;

/// Утилита: абсолютный путь, константные аргументы, разбор вывода.
type Tool = (&'static str, &'static [&'static str], Classify);

fn platform() -> Option<Tool> {
    let windows: Tool = (REG, &REG_ARGS, windows_state);
    let macos: Tool = (DEFAULTS, &DEFAULTS_ARGS, macos_state);
    if cfg!(windows) {
        Some(windows)
    } else if cfg!(target_os = "macos") {
        Some(macos)
    } else {
        None
    }
}

/// Читает настройку. Ошибка запуска, тайм-аут, непонятный вывод — `Unknown`.
pub fn read_extensions() -> ExtState {
    match platform() {
        Some((program, args, classify)) => match run(program, args, TIMEOUT) {
            Some(out) => classify(&out),
            None => ExtState::Unknown,
        },
        None => ExtState::Unknown,
    }
}

/// Windows: последняя пара токенов `REG_DWORD 0x0|0x1` (как `/REG_DWORD\s+0x0$/i` в core.cjs).
pub fn windows_state(o: &Output) -> ExtState {
    if !o.ok {
        return ExtState::Unknown;
    }
    let tokens: Vec<&str> = o.out.split_whitespace().collect();
    match tokens.as_slice() {
        [.., ty, value] if ty.eq_ignore_ascii_case("REG_DWORD") => {
            if value.eq_ignore_ascii_case("0x0") {
                ExtState::Shown
            } else if value.eq_ignore_ascii_case("0x1") {
                ExtState::Hidden
            } else {
                ExtState::Unknown
            }
        }
        _ => ExtState::Unknown,
    }
}

/// macOS: `1/true/yes` → shown, `0/false/no` → hidden, ключ отсутствует → unset.
pub fn macos_state(o: &Output) -> ExtState {
    if !o.ok {
        let missing = o.err.contains("Could not find key 'AppleShowAllExtensions'")
            || o.err.lines().any(|line| {
                line.find(MAC_KEY)
                    .map_or(false, |i| line[i + MAC_KEY.len()..].contains("does not exist"))
            });
        return if missing {
            ExtState::Unset
        } else {
            ExtState::Unknown
        };
    }
    let v = o.out.trim();
    if ["1", "true", "yes"].iter().any(|s| v.eq_ignore_ascii_case(s)) {
        ExtState::Shown
    } else if ["0", "false", "no"].iter().any(|s| v.eq_ignore_ascii_case(s)) {
        ExtState::Hidden
    } else {
        ExtState::Unknown
    }
}

#[cfg(windows)]
fn hide_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_window(_: &mut Command) {}

fn capture<R: Read + Send + 'static>(mut r: R) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = (&mut r).take(MAX_CAPTURE).read_to_end(&mut buf);
        // Вычитать остаток, чтобы утилита не повисла на заполненном канале.
        let _ = io::copy(&mut r, &mut io::sink());
        buf
    })
}

/// Запускает утилиту без оболочки. `None` — не запустилась или не уложилась в тайм-аут.
pub fn run(program: &str, args: &[&str], timeout: Duration) -> Option<Output> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let out = child.stdout.take().map(capture);
    let err = child.stderr.take().map(capture);
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(POLL),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let out = out.and_then(|h| h.join().ok()).unwrap_or_default();
    let err = err.and_then(|h| h.join().ok()).unwrap_or_default();
    let status = status?;
    Some(Output {
        ok: status.success(),
        out: String::from_utf8_lossy(&out).trim().to_string(),
        err: String::from_utf8_lossy(&err).trim().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(out: &str) -> Output {
        Output { ok: true, out: out.trim().into(), err: String::new() }
    }

    fn fail(err: &str) -> Output {
        Output { ok: false, out: String::new(), err: err.trim().into() }
    }

    #[test]
    fn windows_values() {
        let head = "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced\r\n    HideFileExt    REG_DWORD    ";
        assert_eq!(windows_state(&ok(&format!("{head}0x0\r\n\r\n"))), ExtState::Shown);
        assert_eq!(windows_state(&ok(&format!("{head}0x1"))), ExtState::Hidden);
        assert_eq!(windows_state(&ok(&format!("{head}0X1"))), ExtState::Hidden);
        assert_eq!(windows_state(&ok("HideFileExt reg_dword 0x0")), ExtState::Shown);
        assert_eq!(windows_state(&ok(&format!("{head}0x2"))), ExtState::Unknown);
        assert_eq!(windows_state(&ok(&format!("{head}0x00"))), ExtState::Unknown);
        assert_eq!(windows_state(&ok("HideFileExt REG_SZ 0x0")), ExtState::Unknown);
        assert_eq!(windows_state(&ok("0x0")), ExtState::Unknown);
        assert_eq!(windows_state(&ok("")), ExtState::Unknown);
        // Значения нет — reg завершается с ошибкой: как в core.cjs, это unknown, не unset.
        assert_eq!(
            windows_state(&fail("ERROR: The system was unable to find the specified registry key or value.")),
            ExtState::Unknown
        );
        let mut both = ok(&format!("{head}0x0"));
        both.ok = false;
        assert_eq!(windows_state(&both), ExtState::Unknown);
    }

    #[test]
    fn macos_values() {
        for v in ["1", "true", "YES", " 1\n"] {
            assert_eq!(macos_state(&ok(v)), ExtState::Shown, "{v}");
        }
        for v in ["0", "False", "no"] {
            assert_eq!(macos_state(&ok(v)), ExtState::Hidden, "{v}");
        }
        for v in ["", "2", "maybe", "1\n0", "truex"] {
            assert_eq!(macos_state(&ok(v)), ExtState::Unknown, "{v}");
        }
    }

    #[test]
    fn macos_missing_key() {
        let modern = "2026-01-01 00:00:00.000 defaults[1:2] \nThe domain/default pair of (kCFPreferencesAnyApplication, AppleShowAllExtensions) does not exist";
        assert_eq!(macos_state(&fail(modern)), ExtState::Unset);
        assert_eq!(
            macos_state(&fail("Could not find key 'AppleShowAllExtensions'")),
            ExtState::Unset
        );
        // «does not exist» на другой строке — не совпадение (как `.` в регулярке core.cjs).
        assert_eq!(
            macos_state(&fail("AppleShowAllExtensions\ndoes not exist")),
            ExtState::Unknown
        );
        assert_eq!(macos_state(&fail("Operation not permitted")), ExtState::Unknown);
        assert_eq!(macos_state(&fail("")), ExtState::Unknown);
    }

    #[test]
    fn state_names() {
        let names: Vec<&str> = [ExtState::Shown, ExtState::Hidden, ExtState::Unset, ExtState::Unknown]
            .iter()
            .map(|s| s.as_str())
            .collect();
        assert_eq!(names, ["shown", "hidden", "unset", "unknown"]);
    }

    #[test]
    fn fixed_commands() {
        assert_eq!(REG_ARGS.join(" "), r"query HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced /v HideFileExt");
        assert_eq!(DEFAULTS_ARGS.join(" "), "read NSGlobalDomain AppleShowAllExtensions");
        assert!(std::path::Path::new(DEFAULTS).is_absolute() || cfg!(windows));
        match platform() {
            Some((p, _, _)) if cfg!(windows) => assert_eq!(p, REG),
            Some((p, _, _)) => assert_eq!(p, DEFAULTS),
            None => assert!(!cfg!(any(windows, target_os = "macos"))),
        }
    }

    #[test]
    fn missing_program_is_none() {
        let missing = std::env::temp_dir().join("localshield-native-no-such-tool");
        assert_eq!(run(missing.to_str().unwrap(), &[], Duration::from_secs(1)), None);
    }

    #[cfg(unix)]
    #[test]
    fn timeout_kills_and_returns_none() {
        let started = Instant::now();
        assert_eq!(run("/bin/sleep", &["5"], Duration::from_millis(100)), None);
        assert!(started.elapsed() < Duration::from_secs(4));
    }
}
