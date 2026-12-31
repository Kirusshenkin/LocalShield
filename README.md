<div align="center">

# LocalShield

**Check your computer’s security settings, review startup items and find duplicate files.**

[![Desktop checks](https://github.com/Kirusshenkin/LocalShield/actions/workflows/test.yml/badge.svg)](https://github.com/Kirusshenkin/LocalShield/actions/workflows/test.yml)
![Platforms](https://img.shields.io/badge/macOS_arm64_·_Windows_x64-242338)
![License](https://img.shields.io/badge/license-ISC-7554cb)

[Download previews](https://github.com/Kirusshenkin/LocalShield/releases) · [Русский](#по-русски) · [Build locally](#build-locally) · [Report an issue](https://github.com/Kirusshenkin/LocalShield/issues)

<img src="docs/home.png" alt="LocalShield home screen with a purple shield and the Check button" width="940">

**0.5 preview** · Russian interface · No account · Optional local AI

</div>

## Start with one check

Choose **Начать проверку** to see what needs attention. Open a finding to read the reason and the next step. Unknown results stay visible when a system tool fails or a check times out.

| Area | What you can do |
| --- | --- |
| System protection | Review firewall and disk encryption, plus Gatekeeper and SIP on Mac or Defender and Secure Boot on Windows |
| App signatures | Review macOS app bundles or selected Windows executables. A signature warning needs investigation |
| File extensions | Show complete filenames after confirmation, then undo the change if needed |
| Storage | Choose a folder, view its space usage and compare duplicate files by content |
| Performance | Review CPU and memory use, startup items and cache estimates |

<table><tr>
<td width="50%"><img src="docs/summary.png" alt="Example report with priorities"></td>
<td width="50%"><img src="docs/performance.png" alt="Performance overview"></td>
</tr><tr>
<td width="50%"><img src="docs/compact.png" alt="Review a setting and use the Fix button in the bottom bar"></td>
<td width="50%"><img src="docs/tools.png" alt="Tools with full-card navigation and search"></td>
</tr></table>

*Screenshots use synthetic demo data.*

### Download and verify

Choose the matching ZIP and SHA256SUMS from the same [release](https://github.com/Kirusshenkin/LocalShield/releases). Compare the hash before extracting. The preview has no verified publisher signature or Apple notarization. If your OS blocks the download, build from source or wait for signed builds.

- **Apple Silicon** — use `shasum -a 256 LocalShield-macOS-arm64.zip`. Extract and open LocalShield.app.
- **Windows x64** — use `Get-FileHash .\LocalShield-Windows-x64.zip`. Extract the entire folder and open LocalShield.exe.

### What changes on your device?

Scanning reads settings and metadata. Duplicate detection reads file contents in the selected folder. Choose a folder you trust and avoid sensitive or actively syncing directories. A user-confirmed extension change stores the previous setting locally. In Downloads you can move one matching copy at a time to the system Trash after confirming both paths. Both files must be directly inside Downloads and at most 512 MiB each. LocalShield repeats the content comparison before moving a copy. Restore it from Trash if needed.

There is no automatic malware removal or comprehensive CVE feed. The browser check covers one Firefox 162.0 advisory. A clean report cannot establish that your computer is safe.

### Optional Ollama

All checks work without a model. To rank findings locally, configure a trusted Ollama server with `OLLAMA_NO_CLOUD=1`, restart it, then run `ollama pull qwen3:8b` while online. Select the model and port (default 11434) under **Настройки ИИ**. After a scan, choose **Выбрать приоритет с ИИ**.

Only check identifiers and severity levels go into the prompt. LocalShield connects to 127.0.0.1 on request. The model can select a priority but cannot run commands. OS certificate services and the model server may independently use the network.

## По-русски

[Скачать предварительную сборку](https://github.com/Kirusshenkin/LocalShield/releases) для Mac с Apple Silicon или Windows x64. Архивы пока без подтверждённой подписи издателя. Если система блокирует запуск, соберите проект из исходников или дождитесь подписанного релиза.

1. Нажмите **Начать проверку**. Нажмите на карточку в сводке, чтобы увидеть причину и следующий шаг.
2. В разделе **Файлы** нажмите **Исправить** внизу окна, чтобы включить показ расширений. Изменение можно отменить. Остальные системные параметры меняются вручную.
3. В **Хранилище** выберите папку и включите поиск дублей. Чтобы убрать копию, выберите «Загрузки» и проверьте оба пути в диалоге. Корзину программа не очищает.
4. Для подсказки установите Ollama, загрузите модель командой `ollama pull qwen3:8b` и выберите её в **Настройках ИИ**. Без модели все проверки доступны.

Предварительная версия проверяет отдельные параметры защиты. Полного поиска уязвимостей и удаления вредоносных программ пока нет. Не размещайте в публичных обсуждениях личные отчёты, пути и снимки рабочего стола.

## Build locally

Use Node.js 24, npm, stable Rust and the native build tools for your platform. Run on macOS or Windows.

```sh
npm ci
cargo build --release --locked --manifest-path native/Cargo.toml
npm run test:native
npm test
npm run smoke
npm start
```

Use `npm start -- --demo` for synthetic data. The smoke test refreshes screenshots. Package locally with `npm run mac` on Apple Silicon or `npm run win` on Windows x64. Output goes to `build/v0.5/`.

The Rust helper performs folder scans and reads extension settings. Electron hosts the UI and system integrations. Three.js renders the section artwork.

[ISC license](LICENSE) · Contributions with reproducible steps and synthetic test data are welcome.
