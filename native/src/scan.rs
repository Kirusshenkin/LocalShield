//! Только чтение: обход каталога, подсчёт файлов и поиск дублей.
//!
//! Модуль не знает про stdin/stdout и JSON — на этапе Tauri переезжает без правок.
//! Ничего не создаёт, не меняет и не удаляет; файлы открываются только на чтение.
//! Один поток, один буфер 64 КиБ: память и диск под контролем, файлы целиком не грузятся.

use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

/// Максимум учтённых файлов.
pub const MAX_FILES: u64 = 200_000;
/// Максимальная глубина каталогов (корень — 0).
pub const MAX_DEPTH: usize = 32;
/// Общий бюджет времени на обход и хеширование.
pub const MAX_TIME: Duration = Duration::from_secs(60);
/// Суммарный объём прочитанного при хешировании.
pub const MAX_HASH_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Максимум групп дублей в ответе.
pub const MAX_GROUPS: usize = 500;
/// Максимум путей в одной группе.
pub const MAX_PATHS: usize = 50;
/// Размер префикса для предварительного хеша.
pub const HEAD_BYTES: u64 = 64 * 1024;
/// Буфер чтения: один на всё сканирование.
const BUF_BYTES: usize = 64 * 1024;
/// Как часто проверять время внутри большого каталога.
const TIME_CHECK_EVERY: u32 = 256;

/// Лимиты сканирования. В бою — `Limits::default()` (константы выше), в тестах — уменьшенные.
#[derive(Debug, Clone)]
pub struct Limits {
    pub files: u64,
    pub depth: usize,
    pub time: Duration,
    pub hash_bytes: u64,
    pub groups: usize,
    pub paths: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            files: MAX_FILES,
            depth: MAX_DEPTH,
            time: MAX_TIME,
            hash_bytes: MAX_HASH_BYTES,
            groups: MAX_GROUPS,
            paths: MAX_PATHS,
        }
    }
}

/// Ошибки корня. Всё остальное — частичный результат, а не ошибка.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanError {
    /// Не абсолютный путь, `.`/`..`, NUL, не существует или недоступен.
    BadRoot,
    /// Существует, но не каталог.
    NotDir,
    /// Корень — симлинк или точка повторного разбора.
    SymlinkRoot,
}

/// Какой лимит сработал первым.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    Files,
    Depth,
    Time,
    Hash,
    Groups,
}

impl Limit {
    pub fn as_str(self) -> &'static str {
        match self {
            Limit::Files => "files",
            Limit::Depth => "depth",
            Limit::Time => "time",
            Limit::Hash => "hash",
            Limit::Groups => "groups",
        }
    }
}

/// Пропущенные объекты.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Skipped {
    /// Симлинки и точки повторного разбора Windows (не открываются, только считаются).
    pub symlinks: u64,
    /// Нет прав (EACCES/EPERM) на каталог или файл.
    pub denied: u64,
    /// Прочее: не UTF-8 имена, спецфайлы, другой том, файл изменился при чтении, ошибки ввода-вывода.
    pub other: u64,
}

/// Группа одинаковых файлов.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Group {
    pub size: u64,
    /// Полный SHA-256 в нижнем регистре.
    pub sha256: String,
    /// Пути относительно корня, разделитель `/`, по алфавиту (байтово), не больше `Limits::paths`.
    pub paths: Vec<String>,
    /// Сколько копий найдено на самом деле (может быть больше, чем `paths.len()`).
    pub copies: u64,
}

impl Group {
    /// `size × (копий − 1)`.
    pub fn wasted(&self) -> u64 {
        self.size.saturating_mul(self.copies.saturating_sub(1))
    }
}

/// Результат сканирования.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    /// Корень в том виде, в каком пришёл.
    pub root: String,
    pub files: u64,
    pub bytes: u64,
    pub skipped: Skipped,
    /// Первый сработавший лимит; `Some` означает `truncated:true`.
    pub limit: Option<Limit>,
    /// По убыванию `wasted`, затем размера, затем хеша.
    pub duplicates: Vec<Group>,
    /// Сумма `wasted` по группам из `duplicates`.
    pub duplicate_bytes: u64,
}

impl Report {
    fn new(root: &str) -> Self {
        Report {
            root: root.to_string(),
            files: 0,
            bytes: 0,
            skipped: Skipped::default(),
            limit: None,
            duplicates: Vec::new(),
            duplicate_bytes: 0,
        }
    }

    pub fn truncated(&self) -> bool {
        self.limit.is_some()
    }

    /// Запоминает лимит, если раньше ни один не сработал.
    pub fn hit(&mut self, limit: Limit) {
        if self.limit.is_none() {
            self.limit = Some(limit);
        }
    }

    /// Пересчитывает `duplicate_bytes` по текущему списку групп.
    pub fn recount(&mut self) {
        self.duplicate_bytes = self
            .duplicates
            .iter()
            .fold(0u64, |acc, g| acc.saturating_add(g.wasted()));
    }
}

/// Сканирует каталог `root` с лимитами `limits`. Только чтение.
pub fn scan_folder(root: &str, limits: &Limits) -> Result<Report, ScanError> {
    let start = Instant::now();
    let (base, root_meta) = check_root(root)?;
    let mut report = Report::new(root);
    let mut by_size: HashMap<u64, Vec<Cand>> = HashMap::new();
    walk(&base, &root_meta, limits, start, &mut report, &mut by_size);
    let raw = if report.limit == Some(Limit::Time) {
        Vec::new()
    } else {
        find_duplicates(by_size, limits, start, &mut report)
    };
    finish(&base, raw, limits, &mut report);
    Ok(report)
}

// ---------- корень ----------

fn check_root(root: &str) -> Result<(PathBuf, Metadata), ScanError> {
    if root.is_empty() || root.contains('\0') {
        return Err(ScanError::BadRoot);
    }
    let path = Path::new(root);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err(ScanError::BadRoot);
    }
    // Сборка из компонентов убирает завершающий разделитель: иначе `link/` раскрыл бы симлинк.
    let base: PathBuf = path.components().collect();
    let meta = fs::symlink_metadata(&base).map_err(|_| ScanError::BadRoot)?;
    match kind(&meta) {
        Kind::Link => Err(ScanError::SymlinkRoot),
        Kind::Dir => Ok((base, meta)),
        _ => Err(ScanError::NotDir),
    }
}

// ---------- классификация через метаданные без перехода по ссылке ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Link,
    Dir,
    File,
    /// Облачная заглушка: считается, но не открывается (иначе начнётся загрузка).
    Stub,
    Other,
}

fn kind(m: &Metadata) -> Kind {
    let ft = m.file_type();
    if ft.is_symlink() || is_reparse(m) {
        Kind::Link
    } else if ft.is_dir() {
        Kind::Dir
    } else if ft.is_file() {
        if is_cloud_stub(m) {
            Kind::Stub
        } else {
            Kind::File
        }
    } else {
        Kind::Other
    }
}

#[cfg(windows)]
fn is_reparse(m: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse(_: &Metadata) -> bool {
    false
}

#[cfg(windows)]
fn is_cloud_stub(m: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const OFFLINE: u32 = 0x0000_1000;
    const RECALL_ON_OPEN: u32 = 0x0004_0000;
    const RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
    m.file_attributes() & (OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS) != 0
}

#[cfg(target_os = "macos")]
fn is_cloud_stub(m: &Metadata) -> bool {
    use std::os::macos::fs::MetadataExt;
    const SF_DATALESS: u32 = 0x4000_0000;
    m.st_flags() & SF_DATALESS != 0
}

#[cfg(not(any(windows, target_os = "macos")))]
fn is_cloud_stub(_: &Metadata) -> bool {
    false
}

/// Идентичность файла: устройство + индексный узел (только Unix).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct Ident {
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
fn ident(m: &Metadata) -> Option<Ident> {
    use std::os::unix::fs::MetadataExt;
    Some(Ident {
        dev: m.dev(),
        ino: m.ino(),
    })
}

#[cfg(not(unix))]
fn ident(_: &Metadata) -> Option<Ident> {
    None
}

#[cfg(unix)]
fn link_count(m: &Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    m.nlink()
}

#[cfg(not(unix))]
fn link_count(_: &Metadata) -> u64 {
    1
}

fn same_device(a: &Metadata, b: &Metadata) -> bool {
    match (ident(a), ident(b)) {
        (Some(x), Some(y)) => x.dev == y.dev,
        _ => true,
    }
}

fn count_err(skipped: &mut Skipped, e: &io::Error) {
    if e.kind() == io::ErrorKind::PermissionDenied {
        skipped.denied += 1;
    } else {
        skipped.other += 1;
    }
}

// ---------- обход ----------

/// Кандидат в дубли: путь и идентичность на момент lstat.
struct Cand {
    path: PathBuf,
    id: Option<Ident>,
}

fn walk(
    base: &Path,
    root_meta: &Metadata,
    limits: &Limits,
    start: Instant,
    report: &mut Report,
    by_size: &mut HashMap<u64, Vec<Cand>>,
) {
    let mut seen_links: HashSet<Ident> = HashSet::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(base.to_path_buf(), 0)];
    let mut ticks: u32 = 0;
    while let Some((dir, depth)) = stack.pop() {
        if start.elapsed() >= limits.time {
            report.hit(Limit::Time);
            return;
        }
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) => {
                count_err(&mut report.skipped, &e);
                continue;
            }
        };
        for entry in entries {
            ticks = ticks.wrapping_add(1);
            if ticks % TIME_CHECK_EVERY == 0 && start.elapsed() >= limits.time {
                report.hit(Limit::Time);
                return;
            }
            let entry = match entry {
                Ok(e) => e,
                Err(e) => {
                    count_err(&mut report.skipped, &e);
                    continue;
                }
            };
            if entry.file_name().to_str().is_none() {
                report.skipped.other += 1;
                continue;
            }
            let path = entry.path();
            let meta = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(e) => {
                    count_err(&mut report.skipped, &e);
                    continue;
                }
            };
            match kind(&meta) {
                Kind::Link => report.skipped.symlinks += 1,
                Kind::Other => report.skipped.other += 1,
                Kind::Dir => {
                    if !same_device(&meta, root_meta) {
                        // Точка монтирования другого тома: не выходим за пределы тома корня.
                        report.skipped.other += 1;
                    } else if depth + 1 > limits.depth {
                        report.hit(Limit::Depth);
                    } else {
                        stack.push((path, depth + 1));
                    }
                }
                k @ (Kind::File | Kind::Stub) => {
                    let id = ident(&meta);
                    if let Some(id) = id {
                        if link_count(&meta) > 1 && !seen_links.insert(id) {
                            continue; // жёсткая ссылка на уже учтённый файл
                        }
                    }
                    if report.files >= limits.files {
                        report.hit(Limit::Files);
                        return;
                    }
                    let len = meta.len();
                    report.files += 1;
                    report.bytes = report.bytes.saturating_add(len);
                    if k == Kind::File && len > 0 {
                        by_size.entry(len).or_default().push(Cand { path, id });
                    }
                }
            }
        }
    }
}

// ---------- хеширование ----------

/// Сырая группа до перевода путей в относительные.
struct Raw {
    size: u64,
    digest: [u8; 32],
    cands: Vec<Cand>,
}

struct Hasher<'a> {
    limits: &'a Limits,
    start: Instant,
    buf: Vec<u8>,
    hashed: u64,
}

impl<'a> Hasher<'a> {
    fn new(limits: &'a Limits, start: Instant) -> Self {
        Hasher {
            limits,
            start,
            buf: vec![0u8; BUF_BYTES],
            hashed: 0,
        }
    }

    /// SHA-256 первых `len` байт файла размера `size`.
    /// `Ok(None)` — файл пропущен (учтено в `skipped`), `Err` — сработал лимит.
    fn digest(
        &mut self,
        c: &Cand,
        size: u64,
        len: u64,
        skipped: &mut Skipped,
    ) -> Result<Option<[u8; 32]>, Limit> {
        if self.start.elapsed() >= self.limits.time {
            return Err(Limit::Time);
        }
        if self.hashed.saturating_add(len) > self.limits.hash_bytes {
            return Err(Limit::Hash);
        }
        let mut file = match open_read(&c.path) {
            Ok(f) => f,
            Err(e) => {
                count_err(skipped, &e);
                return Ok(None);
            }
        };
        if !still_same(&file, c, size) {
            skipped.other += 1;
            return Ok(None);
        }
        let mut hasher = Sha256::new();
        let mut left = len;
        while left > 0 {
            if self.start.elapsed() >= self.limits.time {
                return Err(Limit::Time);
            }
            let want = left.min(self.buf.len() as u64) as usize;
            match file.read(&mut self.buf[..want]) {
                Ok(0) => {
                    skipped.other += 1; // файл укоротился
                    return Ok(None);
                }
                Ok(n) => {
                    hasher.update(&self.buf[..n]);
                    left -= n as u64;
                    self.hashed += n as u64;
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => {
                    count_err(skipped, &e);
                    return Ok(None);
                }
            }
        }
        if !still_same(&file, c, size) {
            skipped.other += 1;
            return Ok(None);
        }
        let out = hasher.finalize();
        let mut d = [0u8; 32];
        d.copy_from_slice(&out);
        Ok(Some(d))
    }
}

/// Открытие только на чтение, без перехода по симлинку там, где это возможно средствами std.
#[cfg(target_os = "macos")]
fn open_read(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    const O_NONBLOCK: i32 = 0x0004;
    const O_NOFOLLOW: i32 = 0x0100;
    OpenOptions::new()
        .read(true)
        .custom_flags(O_NOFOLLOW | O_NONBLOCK)
        .open(path)
}

#[cfg(windows)]
fn open_read(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_SEQUENTIAL_SCAN: u32 = 0x0800_0000;
    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN)
        .open(path)
}

/// Прочие Unix (только для тестов на Linux): подмену ловит сверка устройства и узла.
#[cfg(not(any(target_os = "macos", windows)))]
fn open_read(path: &Path) -> io::Result<File> {
    OpenOptions::new().read(true).open(path)
}

/// После открытия: обычный файл, тот же размер, тот же узел (Unix).
fn still_same(f: &File, c: &Cand, size: u64) -> bool {
    match f.metadata() {
        Ok(m) => {
            m.file_type().is_file()
                && !is_reparse(&m)
                && m.len() == size
                && (c.id.is_none() || ident(&m) == c.id)
        }
        Err(_) => false,
    }
}

fn potential(e: &(u64, Vec<Cand>)) -> u64 {
    e.0.saturating_mul(e.1.len() as u64 - 1)
}

/// Хеширует только кандидатов одного размера: сначала префикс, затем полный файл.
/// Сначала размеры с наибольшим потенциальным выигрышем — бюджет хеша тратится на важное.
fn find_duplicates(
    by_size: HashMap<u64, Vec<Cand>>,
    limits: &Limits,
    start: Instant,
    report: &mut Report,
) -> Vec<Raw> {
    let mut sizes: Vec<(u64, Vec<Cand>)> =
        by_size.into_iter().filter(|(_, v)| v.len() > 1).collect();
    sizes.sort_by(|a, b| potential(b).cmp(&potential(a)).then(b.0.cmp(&a.0)));
    let mut hasher = Hasher::new(limits, start);
    let mut raw = Vec::new();
    for (size, cands) in sizes {
        if let Err(limit) = group_size(size, cands, &mut hasher, &mut report.skipped, &mut raw) {
            report.hit(limit);
            break;
        }
    }
    raw
}

fn group_size(
    size: u64,
    cands: Vec<Cand>,
    hasher: &mut Hasher,
    skipped: &mut Skipped,
    raw: &mut Vec<Raw>,
) -> Result<(), Limit> {
    let head = size.min(HEAD_BYTES);
    let mut by_head: HashMap<[u8; 32], Vec<Cand>> = HashMap::new();
    for c in cands {
        if let Some(d) = hasher.digest(&c, size, head, skipped)? {
            by_head.entry(d).or_default().push(c);
        }
    }
    let mut heads: Vec<([u8; 32], Vec<Cand>)> =
        by_head.into_iter().filter(|(_, v)| v.len() > 1).collect();
    heads.sort_by(|a, b| a.0.cmp(&b.0));
    for (d, list) in heads {
        if size <= HEAD_BYTES {
            // Префикс и есть весь файл: хеш префикса — полный SHA-256.
            raw.push(Raw {
                size,
                digest: d,
                cands: list,
            });
            continue;
        }
        let mut by_full: HashMap<[u8; 32], Vec<Cand>> = HashMap::new();
        for c in list {
            if let Some(f) = hasher.digest(&c, size, size, skipped)? {
                by_full.entry(f).or_default().push(c);
            }
        }
        for (f, l) in by_full {
            if l.len() > 1 {
                raw.push(Raw {
                    size,
                    digest: f,
                    cands: l,
                });
            }
        }
    }
    Ok(())
}

// ---------- итог ----------

/// Путь относительно корня через `/`. Только обычные UTF-8 компоненты.
fn rel(base: &Path, p: &Path) -> Option<String> {
    let r = p.strip_prefix(base).ok()?;
    let mut parts = Vec::new();
    for c in r.components() {
        match c {
            Component::Normal(s) => parts.push(s.to_str()?),
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn hex(d: &[u8; 32]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(64);
    for b in d {
        s.push(DIGITS[(b >> 4) as usize] as char);
        s.push(DIGITS[(b & 0x0f) as usize] as char);
    }
    s
}

fn finish(base: &Path, raw: Vec<Raw>, limits: &Limits, report: &mut Report) {
    let mut groups: Vec<Group> = Vec::new();
    for r in raw {
        let mut paths: Vec<String> = r.cands.iter().filter_map(|c| rel(base, &c.path)).collect();
        paths.sort();
        paths.dedup();
        if paths.len() < 2 {
            continue;
        }
        groups.push(Group {
            size: r.size,
            sha256: hex(&r.digest),
            copies: paths.len() as u64,
            paths,
        });
    }
    groups.sort_by(|a, b| {
        b.wasted()
            .cmp(&a.wasted())
            .then(b.size.cmp(&a.size))
            .then(a.sha256.cmp(&b.sha256))
    });
    if groups.len() > limits.groups {
        groups.truncate(limits.groups);
        report.hit(Limit::Groups);
    }
    let mut trimmed = false;
    for g in &mut groups {
        if g.paths.len() > limits.paths {
            g.paths.truncate(limits.paths);
            trimmed = true;
        }
    }
    if trimmed {
        report.hit(Limit::Groups);
    }
    report.duplicates = groups;
    report.recount();
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::SystemTime;

    static SEQ: AtomicUsize = AtomicUsize::new(0);

    /// Синтетический временный каталог; удаляется только он сам после теста.
    pub(crate) struct TempDir(pub PathBuf);

    impl TempDir {
        pub(crate) fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "localshield-native-{}-{}-{}",
                tag,
                std::process::id(),
                SEQ.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir(&p).unwrap();
            TempDir(p)
        }
        pub(crate) fn root(&self) -> &str {
            self.0.to_str().unwrap()
        }
        pub(crate) fn file(&self, rel: &str, data: &[u8]) {
            let p = self.0.join(rel);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(p, data).unwrap();
        }
        pub(crate) fn dir(&self, rel: &str) {
            fs::create_dir_all(self.0.join(rel)).unwrap();
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sha(data: &[u8]) -> String {
        let out = Sha256::digest(data);
        let mut d = [0u8; 32];
        d.copy_from_slice(&out);
        hex(&d)
    }

    fn scan(t: &TempDir) -> Report {
        scan_folder(t.root(), &Limits::default()).unwrap()
    }

    fn snapshot(p: &Path, out: &mut Vec<(PathBuf, u64, Option<SystemTime>, bool)>) {
        let m = fs::symlink_metadata(p).unwrap();
        out.push((p.to_path_buf(), m.len(), m.modified().ok(), m.is_dir()));
        if m.is_dir() {
            let mut names: Vec<_> = fs::read_dir(p).unwrap().map(|e| e.unwrap().path()).collect();
            names.sort();
            for n in names {
                snapshot(&n, out);
            }
        }
    }

    #[test]
    fn counts_files_bytes_and_duplicates() {
        let t = TempDir::new("basic");
        t.file("a.txt", b"hello");
        t.file("b.txt", b"hello");
        t.file("sub/c.txt", b"hello");
        t.file("d.txt", b"world"); // тот же размер, другое содержимое
        t.file("e.bin", b"");
        t.file("sub/deep/f.bin", b""); // пустые не группируются
        t.file("g.txt", b"xy");
        t.file("h.txt", b"xy");
        let r = scan(&t);
        assert_eq!(r.files, 8);
        assert_eq!(r.bytes, 5 * 4 + 2 * 2);
        assert_eq!(r.skipped, Skipped::default());
        assert_eq!(r.limit, None);
        assert!(!r.truncated());
        assert_eq!(r.duplicates.len(), 2);
        let g = &r.duplicates[0];
        assert_eq!(g.size, 5);
        assert_eq!(g.sha256, sha(b"hello"));
        assert_eq!(g.paths, vec!["a.txt", "b.txt", "sub/c.txt"]);
        assert_eq!(g.copies, 3);
        let g2 = &r.duplicates[1];
        assert_eq!(g2.size, 2);
        assert_eq!(g2.paths, vec!["g.txt", "h.txt"]);
        assert_eq!(r.duplicate_bytes, 5 * 2 + 2);
        assert_eq!(r.root, t.root());
    }

    #[test]
    fn large_files_compare_full_content() {
        let t = TempDir::new("large");
        let mut a = vec![7u8; (HEAD_BYTES as usize) * 2 + 123];
        t.file("same1.bin", &a);
        t.file("same2.bin", &a);
        // Совпадает префикс 64 КиБ, отличается хвост.
        let last = a.len() - 1;
        a[last] = 8;
        t.file("tail.bin", &a);
        let r = scan(&t);
        assert_eq!(r.duplicates.len(), 1);
        assert_eq!(r.duplicates[0].paths, vec!["same1.bin", "same2.bin"]);
        a[last] = 7;
        assert_eq!(r.duplicates[0].sha256, sha(&a));
        assert_eq!(r.duplicate_bytes, a.len() as u64);
    }

    #[test]
    fn groups_sorted_by_wasted_bytes() {
        let t = TempDir::new("order");
        t.file("small1", b"ab");
        t.file("small2", b"ab");
        t.file("small3", b"ab");
        t.file("small4", b"ab"); // 2 × 3 = 6
        t.file("big1", b"0123456789"); // 10 × 1 = 10
        t.file("big2", b"0123456789");
        let r = scan(&t);
        let sizes: Vec<u64> = r.duplicates.iter().map(|g| g.size).collect();
        assert_eq!(sizes, vec![10, 2]);
        assert_eq!(r.duplicate_bytes, 16);
    }

    #[test]
    fn root_errors() {
        let t = TempDir::new("roots");
        t.file("plain.txt", b"x");
        let file = t.0.join("plain.txt");
        assert_eq!(scan_folder("relative/path", &Limits::default()), Err(ScanError::BadRoot));
        assert_eq!(scan_folder("", &Limits::default()), Err(ScanError::BadRoot));
        assert_eq!(
            scan_folder(t.0.join("missing").to_str().unwrap(), &Limits::default()),
            Err(ScanError::BadRoot)
        );
        let dotdot = format!("{}{}..{}x", t.root(), std::path::MAIN_SEPARATOR, std::path::MAIN_SEPARATOR);
        assert_eq!(scan_folder(&dotdot, &Limits::default()), Err(ScanError::BadRoot));
        assert_eq!(
            scan_folder(&format!("{}\0", t.root()), &Limits::default()),
            Err(ScanError::BadRoot)
        );
        assert_eq!(scan_folder(file.to_str().unwrap(), &Limits::default()), Err(ScanError::NotDir));
        // Завершающий разделитель допустим.
        let slash = format!("{}{}", t.root(), std::path::MAIN_SEPARATOR);
        let r = scan_folder(&slash, &Limits::default()).unwrap();
        assert_eq!(r.files, 1);
        assert_eq!(r.root, slash);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_counted_not_followed() {
        use std::os::unix::fs::symlink;
        let outside = TempDir::new("outside");
        outside.file("secret1", b"same");
        outside.file("secret2", b"same");
        let t = TempDir::new("links");
        t.file("real.txt", b"same");
        symlink(&outside.0, t.0.join("dirlink")).unwrap();
        symlink(t.0.join("real.txt"), t.0.join("filelink")).unwrap();
        symlink(t.0.join("nowhere"), t.0.join("broken")).unwrap();
        let r = scan(&t);
        assert_eq!(r.files, 1);
        assert_eq!(r.bytes, 4);
        assert_eq!(r.skipped.symlinks, 3);
        assert!(r.duplicates.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_root_rejected_even_with_trailing_slash() {
        use std::os::unix::fs::symlink;
        let target = TempDir::new("target");
        target.file("x", b"x");
        let t = TempDir::new("linkroot");
        let link = t.0.join("root");
        symlink(&target.0, &link).unwrap();
        let s = link.to_str().unwrap();
        assert_eq!(scan_folder(s, &Limits::default()), Err(ScanError::SymlinkRoot));
        assert_eq!(scan_folder(&format!("{}/", s), &Limits::default()), Err(ScanError::SymlinkRoot));
    }

    #[cfg(unix)]
    #[test]
    fn hard_links_counted_once() {
        let t = TempDir::new("hard");
        t.file("orig", b"payload");
        fs::hard_link(t.0.join("orig"), t.0.join("alias")).unwrap();
        t.file("copy", b"payload");
        let r = scan(&t);
        assert_eq!(r.files, 2);
        assert_eq!(r.bytes, 14);
        assert_eq!(r.duplicates.len(), 1);
        assert_eq!(r.duplicates[0].paths.len(), 2);
        assert!(r.duplicates[0].paths.contains(&"copy".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn denied_directory_counted() {
        use std::os::unix::fs::PermissionsExt;
        let t = TempDir::new("denied");
        t.file("locked/inner.txt", b"x");
        t.file("open.txt", b"y");
        let locked = t.0.join("locked");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let readable = fs::read_dir(&locked).is_ok(); // root обходит права
        let r = scan(&t);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        if !readable {
            assert_eq!(r.skipped.denied, 1);
            assert_eq!(r.files, 1);
        }
    }

    #[test]
    fn files_limit() {
        let t = TempDir::new("files");
        for i in 0..5 {
            t.file(&format!("f{i}"), b"z");
        }
        let lim = Limits { files: 3, ..Limits::default() };
        let r = scan_folder(t.root(), &lim).unwrap();
        assert_eq!(r.files, 3);
        assert_eq!(r.limit, Some(Limit::Files));
        assert!(r.truncated());
        // Ровно на границе — не усечение.
        let lim = Limits { files: 5, ..Limits::default() };
        assert_eq!(scan_folder(t.root(), &lim).unwrap().limit, None);
    }

    #[test]
    fn depth_limit() {
        let t = TempDir::new("depth");
        t.file("top.txt", b"1");
        t.file("a/one.txt", b"2");
        t.file("a/b/two.txt", b"3");
        let lim = Limits { depth: 1, ..Limits::default() };
        let r = scan_folder(t.root(), &lim).unwrap();
        assert_eq!(r.files, 2);
        assert_eq!(r.limit, Some(Limit::Depth));
        let lim = Limits { depth: 2, ..Limits::default() };
        let r = scan_folder(t.root(), &lim).unwrap();
        assert_eq!((r.files, r.limit), (3, None));
    }

    #[test]
    fn time_limit() {
        let t = TempDir::new("time");
        t.file("a", b"q");
        t.file("b", b"q");
        let lim = Limits { time: Duration::ZERO, ..Limits::default() };
        let r = scan_folder(t.root(), &lim).unwrap();
        assert_eq!(r.limit, Some(Limit::Time));
        assert!(r.duplicates.is_empty());
    }

    #[test]
    fn hash_limit() {
        let t = TempDir::new("hash");
        t.file("a", b"0123456789");
        t.file("b", b"0123456789");
        let lim = Limits { hash_bytes: 15, ..Limits::default() };
        let r = scan_folder(t.root(), &lim).unwrap();
        assert_eq!(r.limit, Some(Limit::Hash));
        assert_eq!(r.files, 2);
        assert!(r.duplicates.is_empty());
        let lim = Limits { hash_bytes: 20, ..Limits::default() };
        let r = scan_folder(t.root(), &lim).unwrap();
        assert_eq!((r.limit, r.duplicates.len()), (None, 1));
    }

    #[test]
    fn groups_limit_keeps_biggest_and_recounts() {
        let t = TempDir::new("groups");
        t.file("a1", b"aaaa");
        t.file("a2", b"aaaa");
        t.file("b1", b"bb");
        t.file("b2", b"bb");
        let lim = Limits { groups: 1, ..Limits::default() };
        let r = scan_folder(t.root(), &lim).unwrap();
        assert_eq!(r.limit, Some(Limit::Groups));
        assert_eq!(r.duplicates.len(), 1);
        assert_eq!(r.duplicates[0].size, 4);
        assert_eq!(r.duplicate_bytes, 4);
    }

    #[test]
    fn paths_limit_keeps_alphabetical_and_real_copies() {
        let t = TempDir::new("paths");
        for n in ["d", "c", "b", "a"] {
            t.file(n, b"dup!");
        }
        let lim = Limits { paths: 2, ..Limits::default() };
        let r = scan_folder(t.root(), &lim).unwrap();
        assert_eq!(r.limit, Some(Limit::Groups));
        assert_eq!(r.duplicates[0].paths, vec!["a", "b"]);
        assert_eq!(r.duplicates[0].copies, 4);
        assert_eq!(r.duplicate_bytes, 12);
    }

    #[test]
    fn first_limit_wins() {
        let mut r = Report::new("/x");
        r.hit(Limit::Depth);
        r.hit(Limit::Hash);
        assert_eq!(r.limit, Some(Limit::Depth));
    }

    #[test]
    fn scan_does_not_modify_tree() {
        let t = TempDir::new("readonly");
        t.file("a", b"same");
        t.file("b", b"same");
        t.file("x/y/z", &vec![3u8; 200_000]);
        t.file("x/y/w", &vec![3u8; 200_000]);
        t.dir("empty");
        let mut before = Vec::new();
        snapshot(&t.0, &mut before);
        let r = scan(&t);
        assert_eq!(r.duplicates.len(), 2);
        let mut after = Vec::new();
        snapshot(&t.0, &mut after);
        assert_eq!(before, after);
    }

    #[test]
    fn rel_and_hex_helpers() {
        let base = std::env::temp_dir().join("base");
        assert_eq!(rel(&base, &base.join("a").join("b.txt")).as_deref(), Some("a/b.txt"));
        assert_eq!(rel(&base, &base), None);
        assert_eq!(hex(&[0xab; 32]), "ab".repeat(32));
    }

    #[test]
    fn limit_names() {
        let names: Vec<&str> = [Limit::Files, Limit::Depth, Limit::Time, Limit::Hash, Limit::Groups]
            .iter()
            .map(|l| l.as_str())
            .collect();
        assert_eq!(names, ["files", "depth", "time", "hash", "groups"]);
    }
}
