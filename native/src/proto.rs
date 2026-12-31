//! Протокол: разбор запроса и сборка ответа. Единственный модуль, знающий про JSON.
//!
//! Запрос: `{"v":1,"op":"scan_folder","root":"<абс. путь>"}` или `{"v":1,"op":"read_extensions"}`.
//! Ответ: `{"v":1,"ok":true,"data":{…}}` или `{"v":1,"ok":false,"error":"<код>"}`.

use crate::{ext, scan};
use serde_json::{json, Value};

/// Лимит запроса (байт, включая перевод строки).
pub const MAX_REQUEST: usize = 64 * 1024;
/// Лимит ответа (байт, включая завершающий перевод строки).
pub const MAX_RESPONSE: usize = 4 * 1024 * 1024;

/// Коды ошибок ответа.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    Protocol,
    BadRoot,
    NotDir,
    SymlinkRoot,
    Internal,
}

impl Code {
    pub fn as_str(self) -> &'static str {
        match self {
            Code::Protocol => "protocol",
            Code::BadRoot => "bad_root",
            Code::NotDir => "not_dir",
            Code::SymlinkRoot => "symlink_root",
            Code::Internal => "internal",
        }
    }
}

impl From<scan::ScanError> for Code {
    fn from(e: scan::ScanError) -> Self {
        match e {
            scan::ScanError::BadRoot => Code::BadRoot,
            scan::ScanError::NotDir => Code::NotDir,
            scan::ScanError::SymlinkRoot => Code::SymlinkRoot,
        }
    }
}

/// Разобранный запрос.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Request {
    ScanFolder { root: String },
    ReadExtensions,
}

/// Строгий разбор: одна строка UTF-8, объект без лишних и повторных полей, `v` строго целое 1.
pub fn parse(input: &[u8]) -> Result<Request, Code> {
    if input.len() > MAX_REQUEST {
        return Err(Code::Protocol);
    }
    let body = input
        .strip_suffix(b"\r\n")
        .or_else(|| input.strip_suffix(b"\n"))
        .unwrap_or(input);
    if body.iter().any(|&b| b == b'\n' || b == b'\r') {
        return Err(Code::Protocol);
    }
    let text = std::str::from_utf8(body).map_err(|_| Code::Protocol)?;
    let value: Value = serde_json::from_str(text).map_err(|_| Code::Protocol)?;
    let obj = value.as_object().ok_or(Code::Protocol)?;
    // serde_json молча оставляет последний из повторных ключей — проверяем сами.
    let mut keys = top_level_keys(text).ok_or(Code::Protocol)?;
    keys.sort();
    if keys.windows(2).any(|w| w[0] == w[1]) || keys.len() != obj.len() {
        return Err(Code::Protocol);
    }
    // `as_u64` даёт None для 1.0, "1", -1 и т.п.
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return Err(Code::Protocol);
    }
    match obj.get("op").and_then(Value::as_str) {
        Some("scan_folder") if obj.len() == 3 => {
            let root = obj.get("root").and_then(Value::as_str).ok_or(Code::Protocol)?;
            Ok(Request::ScanFolder {
                root: root.to_string(),
            })
        }
        Some("read_extensions") if obj.len() == 2 => Ok(Request::ReadExtensions),
        _ => Err(Code::Protocol),
    }
}

/// Ключи верхнего уровня уже проверенного JSON-объекта (с раскрытыми экранированиями).
fn top_level_keys(text: &str) -> Option<Vec<String>> {
    let b = text.as_bytes();
    let mut depth = 0usize;
    let mut keys = Vec::new();
    let mut i = 0usize;
    while i < b.len() {
        match b[i] {
            b'"' => {
                let start = i;
                i += 1;
                while i < b.len() && b[i] != b'"' {
                    i += if b[i] == b'\\' { 2 } else { 1 };
                }
                if i >= b.len() {
                    return None;
                }
                let end = i + 1;
                if depth == 1 {
                    let mut j = end;
                    while j < b.len() && matches!(b[j], b' ' | b'\t' | b'\n' | b'\r') {
                        j += 1;
                    }
                    if j < b.len() && b[j] == b':' {
                        keys.push(serde_json::from_str::<String>(&text[start..end]).ok()?);
                    }
                }
                i = end;
                continue;
            }
            b'{' | b'[' => depth += 1,
            b'}' | b']' => depth = depth.checked_sub(1)?,
            _ => {}
        }
        i += 1;
    }
    Some(keys)
}

/// Ответ-ошибка.
pub fn failure(code: Code) -> String {
    json!({"v": 1, "ok": false, "error": code.as_str()}).to_string()
}

fn success(data: Value) -> String {
    json!({"v": 1, "ok": true, "data": data}).to_string()
}

/// Обрабатывает запрос целиком. `None` — запрос не прочитан (слишком длинный или ошибка ввода).
pub fn respond(input: Option<&[u8]>) -> String {
    let request = match input.ok_or(Code::Protocol).and_then(parse) {
        Ok(r) => r,
        Err(code) => return failure(code),
    };
    match request {
        Request::ReadExtensions => success(json!({"state": ext::read_extensions().as_str()})),
        Request::ScanFolder { root } => match scan::scan_folder(&root, &scan::Limits::default()) {
            Ok(report) => scan_response(report, MAX_RESPONSE),
            Err(e) => failure(e.into()),
        },
    }
}

fn group_json(g: &scan::Group) -> Value {
    json!({"size": g.size, "sha256": g.sha256, "paths": g.paths})
}

fn report_json(r: &scan::Report) -> Value {
    json!({
        "root": r.root,
        "files": r.files,
        "bytes": r.bytes,
        "skipped": {
            "symlinks": r.skipped.symlinks,
            "denied": r.skipped.denied,
            "other": r.skipped.other,
        },
        "truncated": r.truncated(),
        "limit": r.limit.map(scan::Limit::as_str),
        "duplicates": r.duplicates.iter().map(group_json).collect::<Vec<_>>(),
        "duplicateBytes": r.duplicate_bytes,
    })
}

/// Собирает ответ `scan_folder`, укладываясь в `max` байт вместе с переводом строки.
/// Не влезающие группы (с конца — самые мелкие) отбрасываются: `truncated`, `limit:"groups"`.
fn scan_response(mut report: scan::Report, max: usize) -> String {
    let budget = max.saturating_sub(1);
    // Наихудшая длина оболочки: флаги усечения и максимальное число в duplicateBytes.
    let probe = scan::Report {
        duplicates: Vec::new(),
        limit: Some(scan::Limit::Groups),
        duplicate_bytes: u64::MAX,
        ..report.clone_head()
    };
    let mut used = success(report_json(&probe)).len();
    let mut keep = 0usize;
    for (i, g) in report.duplicates.iter().enumerate() {
        let len = group_json(g).to_string().len() + usize::from(i > 0);
        if used + len > budget {
            break;
        }
        used += len;
        keep += 1;
    }
    if keep < report.duplicates.len() {
        report.duplicates.truncate(keep);
        report.hit(scan::Limit::Groups);
        report.recount();
    }
    let out = success(report_json(&report));
    if out.len() > budget {
        return failure(Code::Internal);
    }
    out
}

impl scan::Report {
    /// Копия без групп (для оценки длины ответа без клонирования путей).
    fn clone_head(&self) -> scan::Report {
        scan::Report {
            root: self.root.clone(),
            files: self.files,
            bytes: self.bytes,
            skipped: self.skipped,
            limit: self.limit,
            duplicates: Vec::new(),
            duplicate_bytes: self.duplicate_bytes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scan::tests::TempDir;

    fn parsed(s: &str) -> Result<Request, Code> {
        parse(s.as_bytes())
    }

    fn value(s: &str) -> Value {
        serde_json::from_str(s).unwrap()
    }

    #[test]
    fn accepts_valid_requests() {
        assert_eq!(parsed(r#"{"v":1,"op":"read_extensions"}"#), Ok(Request::ReadExtensions));
        assert_eq!(parsed("{\"op\":\"read_extensions\",\"v\":1}\n"), Ok(Request::ReadExtensions));
        assert_eq!(
            parsed("{ \"v\" : 1 , \"op\" : \"scan_folder\" , \"root\" : \"/a b/\\u00e9\" }\r\n"),
            Ok(Request::ScanFolder { root: "/a b/é".into() })
        );
    }

    #[test]
    fn rejects_bad_requests() {
        let bad = [
            "",
            "\n",
            "garbage",
            "[]",
            "null",
            r#""v""#,
            r#"{"v":1,"op":"read_extensions","x":0}"#,
            r#"{"v":1,"op":"read_extensions","root":"/"}"#,
            r#"{"v":1,"op":"scan_folder"}"#,
            r#"{"v":1,"op":"scan_folder","root":1}"#,
            r#"{"v":1,"op":"scan_folder","root":null}"#,
            r#"{"v":1,"op":"scan_folder","root":"/","extra":true}"#,
            r#"{"v":1,"op":"delete","root":"/"}"#,
            r#"{"v":1,"op":"SCAN_FOLDER","root":"/"}"#,
            r#"{"v":2,"op":"read_extensions"}"#,
            r#"{"v":"1","op":"read_extensions"}"#,
            r#"{"v":1.0,"op":"read_extensions"}"#,
            r#"{"v":true,"op":"read_extensions"}"#,
            r#"{"op":"read_extensions"}"#,
            r#"{"v":1}"#,
            r#"{"v":1,"op":["read_extensions"]}"#,
            r#"{"v":1,"op":"read_extensions","v":1}"#,
            r#"{"v":1,"op":"read_extensions","\u0076":1}"#,
            r#"{"v":1,"op":"scan_folder","root":"/a","root":"/b"}"#,
            "{\"v\":1,\"op\":\"read_extensions\"}\n{\"v\":1,\"op\":\"read_extensions\"}",
            "{\"v\":1,\n\"op\":\"read_extensions\"}",
            "{\"v\":1,\"op\":\"read_extensions\"}\n\n",
            "\u{feff}{\"v\":1,\"op\":\"read_extensions\"}",
            r#"{"v":1,"op":"read_extensions"} {}"#,
        ];
        for s in bad {
            assert_eq!(parsed(s), Err(Code::Protocol), "{s:?}");
        }
        assert_eq!(parse(b"{\"v\":1,\"op\":\"scan_folder\",\"root\":\"/\xff\"}"), Err(Code::Protocol));
        let mut huge = br#"{"v":1,"op":"scan_folder","root":"/"#.to_vec();
        huge.resize(MAX_REQUEST + 10, b'a');
        assert_eq!(parse(&huge), Err(Code::Protocol));
    }

    #[test]
    fn keys_ignore_nested_objects() {
        assert_eq!(
            top_level_keys(r#"{"a":{"b":1,"c":[{"d":2}]},"e":"f:\"g\"","h":[1,"i"]}"#),
            Some(vec!["a".into(), "e".into(), "h".into()])
        );
        assert_eq!(top_level_keys(r#"{"\u0076":1,"v":2}"#), Some(vec!["v".into(), "v".into()]));
    }

    #[test]
    fn respond_errors() {
        let protocol = json!({"v": 1, "ok": false, "error": "protocol"});
        assert_eq!(value(&respond(None)), protocol);
        assert_eq!(value(&respond(Some(b"junk"))), protocol);
        assert_eq!(
            value(&respond(Some(br#"{"v":1,"op":"scan_folder","root":"relative"}"#))),
            json!({"v": 1, "ok": false, "error": "bad_root"})
        );
        let t = TempDir::new("proto-notdir");
        t.file("f", b"x");
        let req = json!({"v": 1, "op": "scan_folder", "root": t.0.join("f").to_str().unwrap()});
        assert_eq!(
            value(&respond(Some(req.to_string().as_bytes()))),
            json!({"v": 1, "ok": false, "error": "not_dir"})
        );
        let codes: Vec<&str> = [Code::Protocol, Code::BadRoot, Code::NotDir, Code::SymlinkRoot, Code::Internal]
            .iter()
            .map(|c| c.as_str())
            .collect();
        assert_eq!(codes, ["protocol", "bad_root", "not_dir", "symlink_root", "internal"]);
    }

    #[test]
    fn respond_scan_shape() {
        let t = TempDir::new("proto-scan");
        t.file("one", b"abc");
        t.file("dir/two", b"abc");
        t.file("three", b"x");
        let req = json!({"v": 1, "op": "scan_folder", "root": t.root()}).to_string() + "\n";
        let out = respond(Some(req.as_bytes()));
        assert!(!out.contains('\n'));
        let v = value(&out);
        assert_eq!(
            v,
            json!({"v": 1, "ok": true, "data": {
                "root": t.root(), "files": 3, "bytes": 7,
                "skipped": {"symlinks": 0, "denied": 0, "other": 0},
                "truncated": false, "limit": null,
                "duplicates": [{
                    "size": 3,
                    "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
                    "paths": ["dir/two", "one"]
                }],
                "duplicateBytes": 3
            }})
        );
    }

    fn fake_report(groups: usize, path_len: usize) -> scan::Report {
        let duplicates = (0..groups)
            .map(|i| scan::Group {
                size: 1000 - i as u64,
                sha256: format!("{:064x}", i),
                paths: vec!["a".repeat(path_len), "b".repeat(path_len)],
                copies: 2,
            })
            .collect();
        let mut r = scan::Report {
            root: "/synthetic".into(),
            files: 2 * groups as u64,
            bytes: 0,
            skipped: scan::Skipped::default(),
            limit: None,
            duplicates,
            duplicate_bytes: 0,
        };
        r.recount();
        r
    }

    #[test]
    fn response_fits_budget() {
        let r = fake_report(20, 100);
        let full = scan_response(r.clone(), MAX_RESPONSE);
        assert_eq!(value(&full)["data"]["duplicates"].as_array().unwrap().len(), 20);
        assert_eq!(value(&full)["data"]["truncated"], json!(false));

        let max = 2000;
        let out = scan_response(r, max);
        assert!(out.len() + 1 <= max);
        let v = value(&out);
        let d = &v["data"];
        let kept = d["duplicates"].as_array().unwrap();
        assert!(!kept.is_empty() && kept.len() < 20);
        assert_eq!(d["truncated"], json!(true));
        assert_eq!(d["limit"], json!("groups"));
        let sum: u64 = kept.iter().map(|g| g["size"].as_u64().unwrap()).sum();
        assert_eq!(d["duplicateBytes"].as_u64(), Some(sum));
    }

    #[test]
    fn worst_case_default_limits_fit_4mib() {
        // 500 групп × 50 путей по 200 байт ≈ 5 МБ, больше 4 МиБ — ответ всё равно влезает.
        let mut r = fake_report(500, 1);
        for g in &mut r.duplicates {
            g.paths = (0..50).map(|j| format!("{:0>200}", j)).collect();
            g.copies = 50;
        }
        r.recount();
        let out = scan_response(r, MAX_RESPONSE);
        assert!(out.len() < MAX_RESPONSE);
        assert_eq!(value(&out)["data"]["limit"], json!("groups"));
    }

    #[test]
    fn existing_limit_kept_when_trimming() {
        let mut r = fake_report(20, 100);
        r.hit(scan::Limit::Time);
        let v = value(&scan_response(r, 2000));
        assert_eq!(v["data"]["limit"], json!("time"));
        assert_eq!(v["data"]["truncated"], json!(true));
    }
}
