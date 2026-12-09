//! gip：Lean（lake）與 C/C++（conan / CMake FetchContent）的套件管理器；
//! Rust、npm、pip 已有完整的套件管理器，gip 直接轉接 cargo / npm / pip。
mod manifest;
mod net;

use manifest::*;
use serde_json::Value;
use std::path::Path;
use std::process::{Command, ExitCode};
use std::{env, fs};

const ECOS: [&str; 5] = ["lean", "cpp", "rust", "npm", "pip"];

const HELP: &str = "gip — 多語言套件管理器（Lean、C/C++；Rust、npm、pip 轉接 cargo / npm / pip）

用法：
  gip search <關鍵字> [-e 語言] [-n 筆數]   搜尋套件（預設搜全部語言，每種 10 筆）
  gip info <套件>                          套件的詳細資料與安裝方式
  gip install <套件>... [--no-sync]        安裝（寫進專案的 manifest，再呼叫 lake / conan / cargo / npm / pip）
  gip remove <套件>... [--no-sync]         移除
  gip list                                 列出目前專案的依賴

<套件> 的寫法：
  lean:mathlib  cpp:fmt  rust:serde  npm:react  pip:requests   指定語言
  mathlib                                                      依目前目錄的專案判斷語言
  github:owner/repo 或 https://github.com/owner/repo            不在索引裡的 GitHub 套件（Lean / C/C++）

語言：lean（lakefile.toml / lakefile.lean）、cpp（conanfile.txt 或 cmake/gip-deps.cmake）、
      rust（cargo add）、npm（npm install）、pip（pip install，有 requirements.txt 會一併寫入）

--no-sync    只改 manifest，不執行 lake update / conan install
環境變數 GIP_REGISTRY：gip 索引網站（預設 https://gip.rucloud.cc）
";

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("gip：{e}");
            ExitCode::FAILURE
        }
    }
}

fn run(args: &[String]) -> Result<(), String> {
    let Some(cmd) = args.first() else {
        print!("{HELP}");
        return Ok(());
    };
    let rest = &args[1..];
    let flag = |f: &str| rest.iter().any(|a| a == f);
    let opt = |short: &str, long: &str| {
        rest.iter().position(|a| a == short || a == long).and_then(|i| rest.get(i + 1)).cloned()
    };
    let positional: Vec<&String> = {
        let mut v = vec![];
        let mut skip = false;
        for a in rest {
            if skip {
                skip = false;
            } else if matches!(a.as_str(), "-e" | "--eco" | "-n" | "--limit") {
                skip = true;
            } else if !a.starts_with("--") {
                v.push(a);
            }
        }
        v
    };
    let sync = !flag("--no-sync");
    match cmd.as_str() {
        "-h" | "--help" | "help" => {
            print!("{HELP}");
            Ok(())
        }
        "-V" | "--version" | "version" => {
            println!("gip {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "search" | "s" => {
            if positional.is_empty() {
                return Err("用法：gip search <關鍵字> [-e 語言]".into());
            }
            let q = positional.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(" ");
            let limit = opt("-n", "--limit").and_then(|n| n.parse().ok()).unwrap_or(10);
            let ecos: Vec<String> = match opt("-e", "--eco") {
                Some(e) if e != "all" => vec![check_eco(&e)?],
                _ => ECOS.iter().map(|s| s.to_string()).collect(),
            };
            cmd_search(&q, &ecos, limit)
        }
        "info" | "show" => {
            let p = positional.first().ok_or("用法：gip info <套件>")?;
            cmd_info(&parse_spec(p)?)
        }
        "install" | "add" | "i" => {
            if positional.is_empty() {
                return Err("用法：gip install <套件>...".into());
            }
            for p in &positional {
                cmd_install(&parse_spec(p)?, sync)?;
            }
            Ok(())
        }
        "remove" | "rm" | "uninstall" => {
            if positional.is_empty() {
                return Err("用法：gip remove <套件>...".into());
            }
            for p in &positional {
                cmd_remove(&parse_spec(p)?, sync)?;
            }
            Ok(())
        }
        "list" | "ls" => cmd_list(),
        other => Err(format!("不認識的指令 {other}（gip --help 看用法）")),
    }
}

fn check_eco(e: &str) -> Result<String, String> {
    let e = match e {
        "c" | "c++" | "cxx" | "conan" => "cpp",
        "lake" => "lean",
        "cargo" | "crates" => "rust",
        "node" | "js" => "npm",
        "python" | "py" | "pypi" => "pip",
        e => e,
    };
    if ECOS.contains(&e) { Ok(e.to_string()) } else { Err(format!("不支援的語言 {e}（可用：{}）", ECOS.join("、"))) }
}

// ---------------------------------------------------------------- 套件寫法

#[derive(Debug)]
struct Spec {
    eco: String,
    name: String,
    /// github:owner/repo 的 owner/repo
    github: Option<String>,
}

/// 依目前目錄的檔案判斷是哪一種專案
fn detect_ecos(dir: &Path) -> Vec<&'static str> {
    let has = |f: &str| dir.join(f).exists();
    let mut v = vec![];
    if has("lakefile.toml") || has("lakefile.lean") {
        v.push("lean");
    }
    if has("conanfile.txt") || has("conanfile.py") || has("CMakeLists.txt") {
        v.push("cpp");
    }
    if has("Cargo.toml") {
        v.push("rust");
    }
    if has("package.json") {
        v.push("npm");
    }
    if has("requirements.txt") || has("pyproject.toml") || has("setup.py") {
        v.push("pip");
    }
    v
}

fn guess_eco(what: &str, allowed: &[&str]) -> Result<String, String> {
    let found: Vec<&str> = detect_ecos(Path::new(".")).into_iter().filter(|e| allowed.contains(e)).collect();
    match found.as_slice() {
        [one] => Ok(one.to_string()),
        [] => Err(format!("看不出目前目錄是哪種專案，請加上語言前綴，例如 lean:{what} 或 cpp:{what}")),
        many => Err(format!("目前目錄同時有 {} 的專案，請加上語言前綴，例如 {}:{what}", many.join("、"), many[0])),
    }
}

fn parse_spec(s: &str) -> Result<Spec, String> {
    let gh = s
        .strip_prefix("github:")
        .or_else(|| s.strip_prefix("https://github.com/"))
        .or_else(|| s.strip_prefix("github.com/"));
    if let Some(full) = gh {
        let full = full.trim_end_matches('/').trim_end_matches(".git");
        if full.split('/').count() != 2 {
            return Err(format!("GitHub 套件要寫成 github:owner/repo（收到 {s}）"));
        }
        let eco = guess_eco(full, &["lean", "cpp"])?;
        return Ok(Spec { eco, name: full.to_string(), github: Some(full.to_string()) });
    }
    if let Some((e, n)) = s.split_once(':') {
        if let Ok(eco) = check_eco(e) {
            return Ok(Spec { eco, name: n.to_string(), github: None });
        }
    }
    Ok(Spec { eco: guess_eco(s, &ECOS)?, name: s.to_string(), github: None })
}

// ---------------------------------------------------------------- 指令

fn human(n: u64) -> String {
    match n {
        n if n >= 1_000_000 => format!("{:.1}M", n as f64 / 1e6),
        n if n >= 1_000 => format!("{:.1}k", n as f64 / 1e3),
        n => n.to_string(),
    }
}

fn cut(s: &str, n: usize) -> String {
    if s.chars().count() > n { s.chars().take(n - 1).collect::<String>() + "…" } else { s.to_string() }
}

fn cmd_search(q: &str, ecos: &[String], limit: usize) -> Result<(), String> {
    // 各語言平行查
    let handles: Vec<_> = ecos
        .iter()
        .map(|e| {
            let (e, q) = (e.clone(), q.to_string());
            std::thread::spawn(move || (e.clone(), net::search(&e, &q, limit)))
        })
        .collect();
    let mut total = 0;
    for h in handles {
        let (eco, res) = h.join().map_err(|_| "搜尋執行緒失敗")?;
        match res {
            Err(e) => eprintln!("[{eco}] 錯誤：{e}"),
            Ok(hits) if hits.is_empty() => {}
            Ok(hits) => {
                println!("\x1b[1m{eco}\x1b[0m（{} 筆）", hits.len());
                for h in hits {
                    total += 1;
                    let pop = match (h.stars, h.downloads) {
                        (Some(s), _) => format!("★{}", human(s)),
                        (_, Some(d)) => format!("↓{}", human(d)),
                        _ => String::new(),
                    };
                    let ver = if h.version.is_empty() { String::new() } else { format!(" {}", h.version) };
                    println!("  {:<32} {:>7}  {}", format!("{}:{}{ver}", h.eco, h.name), pop, cut(&h.description, 60));
                }
            }
        }
    }
    if total == 0 {
        println!("找不到符合「{q}」的套件");
    }
    Ok(())
}

fn fetch_pkg(spec: &Spec) -> Result<Value, String> {
    if let Some(full) = &spec.github {
        return github_pkg(&spec.eco, full);
    }
    net::info(&spec.eco, &spec.name)?.ok_or_else(|| {
        let hint = match spec.eco.as_str() {
            "lean" => "；不在 gip 索引裡的 Lean 套件可以用 lean:owner/name（Reservoir）或 github:owner/repo",
            "cpp" => "；不在 gip 索引裡的 C/C++ 套件可以用 github:owner/repo",
            _ => "",
        };
        format!("找不到套件 {}:{}{hint}", spec.eco, spec.name)
    })
}

/// 不在索引裡的 GitHub repo → 跟索引一樣格式的記錄
fn github_pkg(eco: &str, full: &str) -> Result<Value, String> {
    // 先看索引裡有沒有（用 owner/repo 查）
    if let Ok(Some(v)) = net::info(eco, full) {
        return Ok(v);
    }
    let repo = net::github_repo(full);
    let branch = repo.as_ref().and_then(|r| r["default_branch"].as_str()).unwrap_or("main").to_string();
    let git = format!("https://github.com/{full}");
    let short = full.split('/').nth(1).unwrap_or(full).to_string();
    let desc = repo.as_ref().and_then(|r| r["description"].as_str()).unwrap_or("").to_string();
    Ok(if eco == "lean" {
        let name = net::lake_name_from_github(full, &branch)
            .ok_or_else(|| format!("{full} 沒有 lakefile.toml / lakefile.lean，不是 Lean 套件"))?;
        serde_json::json!({"eco": "lean", "name": name, "repo": full, "description": desc, "reservoir": false,
            "install": {"lake": name, "git": git, "rev": branch}})
    } else {
        serde_json::json!({"eco": "cpp", "name": short.to_lowercase(), "repo": full, "description": desc, "conan": false,
            "install": {"conan": null, "git": git, "tag": branch, "cmake": true}})
    })
}

fn cmd_info(spec: &Spec) -> Result<(), String> {
    let p = fetch_pkg(spec)?;
    let s = |k: &str| p[k].as_str().unwrap_or("").to_string();
    println!("\x1b[1m{}:{}\x1b[0m {}", spec.eco, s("name"), s("version"));
    if !s("description").is_empty() {
        println!("{}", s("description"));
    }
    let row = |k: &str, v: String| {
        if !v.is_empty() {
            println!("  {k}：{v}");
        }
    };
    row("星數", p["stars"].as_u64().map(human).unwrap_or_default());
    row("下載數", p["downloads"].as_u64().map(human).unwrap_or_default());
    row("授權", s("license"));
    row("GitHub", if s("repo").is_empty() { String::new() } else { format!("https://github.com/{}", s("repo")) });
    row("首頁", s("homepage"));
    row("網址", s("url"));
    if spec.eco == "lean" && p["reservoir"] == Value::Bool(false) {
        println!("  （Reservoir 沒有收錄，用 GitHub 的 git 位址）");
    }
    if !s("snippet").is_empty() {
        println!("\n安裝：gip install {}:{}\n或手動加到 {}：\n{}", spec.eco, s("name"), s("manifest"), indent(&s("snippet")));
    }
    Ok(())
}

fn indent(s: &str) -> String {
    s.lines().map(|l| format!("    {l}")).collect::<Vec<_>>().join("\n")
}

fn read(path: &str) -> Option<String> {
    fs::read_to_string(path).ok()
}

fn write(path: &str, text: &str) -> Result<(), String> {
    if let Some(dir) = Path::new(path).parent().filter(|d| !d.as_os_str().is_empty()) {
        fs::create_dir_all(dir).map_err(|e| format!("建立 {} 失敗：{e}", dir.display()))?;
    }
    fs::write(path, text).map_err(|e| format!("寫入 {path} 失敗：{e}"))
}

/// 執行外部工具（lake、conan、cargo、npm、pip）
fn tool(prog: &str, args: &[&str]) -> Result<(), String> {
    println!("\x1b[2m→ {prog} {}\x1b[0m", args.join(" "));
    let status = Command::new(prog).args(args).status().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("找不到 {prog}，請先安裝它（或加 --no-sync 只改 manifest）")
        } else {
            format!("執行 {prog} 失敗：{e}")
        }
    })?;
    if status.success() { Ok(()) } else { Err(format!("{prog} 結束碼 {}", status.code().unwrap_or(-1))) }
}

fn python() -> String {
    env::var("GIP_PYTHON").unwrap_or_else(|_| "python3".into())
}

fn cmd_install(spec: &Spec, sync: bool) -> Result<(), String> {
    match spec.eco.as_str() {
        "rust" => tool("cargo", &["add", &spec.name]),
        "npm" => tool("npm", &["install", &spec.name]),
        "pip" => {
            if sync {
                tool(&python(), &["-m", "pip", "install", &spec.name])?;
            }
            if let Some(t) = read("requirements.txt") {
                if let Some(t) = requirements_add(&t, &spec.name) {
                    write("requirements.txt", &t)?;
                    println!("已加到 requirements.txt：{}", spec.name);
                }
            }
            Ok(())
        }
        "lean" => install_lean(&fetch_pkg(spec)?, sync),
        "cpp" => install_cpp(&fetch_pkg(spec)?, sync),
        _ => unreachable!(),
    }
}

fn lean_dep(p: &Value) -> Result<LeanDep, String> {
    let i = &p["install"];
    let name = i["lake"].as_str().or(p["name"].as_str()).ok_or("索引資料缺少套件名稱")?.to_string();
    Ok(match i["scope"].as_str() {
        Some(scope) => LeanDep::Scope { name, scope: scope.to_string() },
        None => LeanDep::Git {
            name,
            git: i["git"].as_str().ok_or("索引資料缺少 git 位址")?.to_string(),
            rev: i["rev"].as_str().unwrap_or("main").to_string(),
        },
    })
}

fn install_lean(p: &Value, sync: bool) -> Result<(), String> {
    let dep = lean_dep(p)?;
    let (file, new) = if let Some(t) = read("lakefile.toml") {
        ("lakefile.toml", lakefile_toml_add(&t, &dep))
    } else if let Some(t) = read("lakefile.lean") {
        ("lakefile.lean", lakefile_lean_add(&t, &dep))
    } else {
        return Err("目前目錄沒有 lakefile.toml 或 lakefile.lean（先 lake new / lake init 建立 Lean 專案）".into());
    };
    match new {
        None => println!("{file} 已經有 {}", dep.name()),
        Some(t) => {
            write(file, &t)?;
            println!("已加到 {file}：{}", dep.name());
        }
    }
    if sync { tool("lake", &["update", dep.name()]) } else { Ok(()) }
}

fn install_cpp(p: &Value, sync: bool) -> Result<(), String> {
    let i = &p["install"];
    let name = p["name"].as_str().unwrap_or("").to_string();
    if let Some(reference) = i["conan"].as_str() {
        if Path::new("conanfile.py").exists() && !Path::new("conanfile.txt").exists() {
            println!("這個專案用 conanfile.py，請在 requirements() 裡加上：\n    self.requires(\"{reference}\")");
            return Ok(());
        }
        let t = read("conanfile.txt").unwrap_or_else(|| CONANFILE_NEW.to_string());
        match conanfile_add(&t, reference) {
            None => println!("conanfile.txt 已經有 {name}"),
            Some(t) => {
                write("conanfile.txt", &t)?;
                println!("已加到 conanfile.txt：{reference}");
            }
        }
        if Path::new("CMakeLists.txt").exists() {
            println!("在 CMakeLists.txt 用 find_package({name}) 與 target_link_libraries 連結（名稱見 conan 的輸出）");
        }
        return if sync { tool("conan", &["install", ".", "--build=missing"]) } else { Ok(()) };
    }
    // ConanCenter 沒有：CMake FetchContent
    let git = i["git"].as_str().ok_or("索引資料缺少 git 位址")?;
    let tag = i["tag"].as_str().unwrap_or("main");
    let t = read(DEPS_CMAKE).unwrap_or_default();
    match deps_cmake_add(&t, &name, git, tag) {
        None => println!("{DEPS_CMAKE} 已經有 {name}"),
        Some(t) => {
            write(DEPS_CMAKE, &t)?;
            println!("已加到 {DEPS_CMAKE}：{name}（{git} @ {tag}）");
        }
    }
    if i["cmake"] == Value::Bool(false) {
        println!("注意：{name} 沒有 CMakeLists.txt，FetchContent 只會下載原始碼（變數 {}_SOURCE_DIR）", cmake_id(&name));
    }
    match read("CMakeLists.txt") {
        Some(c) => {
            if let Some(c) = cmakelists_include(&c) {
                write("CMakeLists.txt", &c)?;
                println!("已在 CMakeLists.txt 加上 include(cmake/gip-deps.cmake)");
            }
        }
        None => println!("在 CMakeLists.txt 的 project(...) 後面加上 include(cmake/gip-deps.cmake)"),
    }
    Ok(())
}

fn cmd_remove(spec: &Spec, sync: bool) -> Result<(), String> {
    let name = spec.github.as_deref().map(|f| f.rsplit('/').next().unwrap_or(f)).unwrap_or(&spec.name);
    match spec.eco.as_str() {
        "rust" => tool("cargo", &["remove", name]),
        "npm" => tool("npm", &["uninstall", name]),
        "pip" => {
            if sync {
                tool(&python(), &["-m", "pip", "uninstall", "-y", name])?;
            }
            if let Some(t) = read("requirements.txt").and_then(|t| requirements_remove(&t, name)) {
                write("requirements.txt", &t)?;
                println!("已從 requirements.txt 移除 {name}");
            }
            Ok(())
        }
        "lean" => {
            let edited = if let Some(t) = read("lakefile.toml") {
                lakefile_toml_remove(&t, name).map(|t| ("lakefile.toml", t))
            } else {
                read("lakefile.lean").and_then(|t| lakefile_lean_remove(&t, name)).map(|t| ("lakefile.lean", t))
            };
            let (file, t) = edited.ok_or_else(|| format!("lakefile 裡沒有 {name}"))?;
            write(file, &t)?;
            println!("已從 {file} 移除 {name}");
            if sync { tool("lake", &["update"]) } else { Ok(()) }
        }
        "cpp" => {
            if let Some(t) = read("conanfile.txt").and_then(|t| conanfile_remove(&t, name)) {
                write("conanfile.txt", &t)?;
                println!("已從 conanfile.txt 移除 {name}");
                return Ok(());
            }
            if let Some(t) = read(DEPS_CMAKE).and_then(|t| deps_cmake_remove(&t, name)) {
                write(DEPS_CMAKE, &t)?;
                println!("已從 {DEPS_CMAKE} 移除 {name}");
                return Ok(());
            }
            Err(format!("conanfile.txt 與 {DEPS_CMAKE} 裡都沒有 {name}"))
        }
        _ => unreachable!(),
    }
}

fn cmd_list() -> Result<(), String> {
    let sources: [(&str, &str, fn(&str) -> Vec<String>); 7] = [
        ("lean", "lakefile.toml", lakefile_toml_list),
        ("lean", "lakefile.lean", lakefile_lean_list),
        ("cpp", "conanfile.txt", conanfile_list),
        ("cpp", DEPS_CMAKE, deps_cmake_list),
        ("rust", "Cargo.toml", cargo_list),
        ("npm", "package.json", package_json_list),
        ("pip", "requirements.txt", requirements_list),
    ];
    let mut any = false;
    for (eco, file, f) in sources {
        if let Some(t) = read(file) {
            any = true;
            let deps = f(&t);
            println!("\x1b[1m{eco}\x1b[0m（{file}，{} 個）", deps.len());
            for d in deps {
                println!("  {d}");
            }
        }
    }
    if !any {
        println!("目前目錄沒有認得的 manifest（lakefile、conanfile.txt、Cargo.toml、package.json、requirements.txt）");
    }
    Ok(())
}
