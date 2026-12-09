//! 端到端測試：起一個假的 gip 索引網站（GIP_REGISTRY），在暫存目錄裡跑 gip 執行檔。
//! 只測 Lean 與 C/C++（--no-sync，不真的呼叫 lake / conan，也不連外網）。
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::Command;
use std::{fs, thread};

fn fake_registry() -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = l.local_addr().unwrap();
    thread::spawn(move || {
        for s in l.incoming() {
            let mut s = s.unwrap();
            let mut line = String::new();
            let mut r = BufReader::new(s.try_clone().unwrap());
            r.read_line(&mut line).unwrap();
            loop {
                let mut h = String::new();
                if r.read_line(&mut h).unwrap() == 0 || h == "\r\n" {
                    break;
                }
            }
            let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
            let (status, body) = route(&path);
            let _ = write!(s, "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
        }
    });
    format!("http://{addr}")
}

fn route(path: &str) -> (&'static str, String) {
    let ok = |v: serde_json::Value| ("200 OK", v.to_string());
    match path {
        "/api/pkg/lean/mathlib" => ok(serde_json::json!({"eco":"lean","name":"mathlib","repo":"leanprover-community/mathlib4",
            "stars": 4809, "description":"The math library of Lean 4","reservoir":true,
            "install":{"lake":"mathlib","scope":"leanprover-community","git":"https://github.com/leanprover-community/mathlib4","rev":"master"},
            "manifest":"lakefile.toml","snippet":"[[require]]\nname = \"mathlib\"\nscope = \"leanprover-community\""})),
        "/api/pkg/lean/leanai" => ok(serde_json::json!({"eco":"lean","name":"leanai","repo":"ccc-lean/leanai","reservoir":false,
            "install":{"lake":"leanai","git":"https://github.com/ccc-lean/leanai","rev":"main"}})),
        "/api/pkg/cpp/fmt" => ok(serde_json::json!({"eco":"cpp","name":"fmt","repo":"fmtlib/fmt","conan":true,
            "install":{"conan":"fmt/12.2.1","git":"https://github.com/fmtlib/fmt","tag":"master","cmake":true}})),
        "/api/pkg/cpp/stb" => ok(serde_json::json!({"eco":"cpp","name":"stb","repo":"nothings/stb","conan":false,
            "install":{"conan":null,"git":"https://github.com/nothings/stb","tag":"master","cmake":false}})),
        p if p.starts_with("/api/search?eco=lean&q=math") => ok(serde_json::json!({"q":"math","results":[{"eco":"lean","results":[
            {"eco":"lean","name":"mathlib","version":"","stars":4809,"description":"The math library of Lean 4"}]}]})),
        _ => ("404 Not Found", r#"{"error":"not found"}"#.to_string()),
    }
}

fn tmpdir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("gip-test-{tag}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn gip(dir: &PathBuf, reg: &str, args: &[&str]) -> (bool, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_gip")).args(args).current_dir(dir).env("GIP_REGISTRY", reg).output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout).to_string() + &String::from_utf8_lossy(&out.stderr);
    (out.status.success(), text)
}

#[test]
fn lean_project() {
    let reg = fake_registry();
    let d = tmpdir("lean");
    fs::write(d.join("lakefile.toml"), "name = \"demo\"\n\n[[lean_lib]]\nname = \"Demo\"\n").unwrap();
    // 沒有語言前綴：從 lakefile 判斷是 Lean
    let (ok, out) = gip(&d, &reg, &["install", "mathlib", "lean:leanai", "--no-sync"]);
    assert!(ok, "{out}");
    let t = fs::read_to_string(d.join("lakefile.toml")).unwrap();
    assert!(t.contains("name = \"mathlib\"\nscope = \"leanprover-community\""), "{t}");
    assert!(t.contains("git = \"https://github.com/ccc-lean/leanai\"\nrev = \"main\""), "{t}");
    let (_, out) = gip(&d, &reg, &["list"]);
    assert!(out.contains("mathlib") && out.contains("leanai"), "{out}");
    let (ok, out) = gip(&d, &reg, &["remove", "leanai", "--no-sync"]);
    assert!(ok, "{out}");
    assert!(!fs::read_to_string(d.join("lakefile.toml")).unwrap().contains("leanai"));
    let (ok, out) = gip(&d, &reg, &["install", "lean:nope", "--no-sync"]);
    assert!(!ok && out.contains("找不到套件 lean:nope"), "{out}");
    let (ok, out) = gip(&d, &reg, &["search", "math", "-e", "lean"]);
    assert!(ok && out.contains("lean:mathlib") && out.contains("★4.8k"), "{out}");
    let (ok, out) = gip(&d, &reg, &["info", "lean:mathlib"]);
    assert!(ok && out.contains("scope = \"leanprover-community\""), "{out}");
}

#[test]
fn cpp_project() {
    let reg = fake_registry();
    let d = tmpdir("cpp");
    fs::write(d.join("CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)\nproject(demo CXX)\nadd_executable(demo main.cpp)\n").unwrap();
    let (ok, out) = gip(&d, &reg, &["install", "fmt", "stb", "--no-sync"]);
    assert!(ok, "{out}");
    let conan = fs::read_to_string(d.join("conanfile.txt")).unwrap();
    assert!(conan.starts_with("[requires]\nfmt/12.2.1\n"), "{conan}");
    let deps = fs::read_to_string(d.join("cmake/gip-deps.cmake")).unwrap();
    assert!(deps.contains("GIT_REPOSITORY https://github.com/nothings/stb"), "{deps}");
    let cm = fs::read_to_string(d.join("CMakeLists.txt")).unwrap();
    assert!(cm.contains("project(demo CXX)\ninclude(cmake/gip-deps.cmake)\n"), "{cm}");
    let (_, out) = gip(&d, &reg, &["list"]);
    assert!(out.contains("fmt/12.2.1") && out.contains("stb"), "{out}");
    let (ok, _) = gip(&d, &reg, &["remove", "fmt", "stb"]);
    assert!(ok);
    assert!(!fs::read_to_string(d.join("conanfile.txt")).unwrap().contains("fmt"));
    assert!(!fs::read_to_string(d.join("cmake/gip-deps.cmake")).unwrap().contains("stb"));
}

#[test]
fn needs_prefix_when_ambiguous() {
    let reg = fake_registry();
    let d = tmpdir("none");
    let (ok, out) = gip(&d, &reg, &["install", "fmt"]);
    assert!(!ok && out.contains("請加上語言前綴"), "{out}");
    let (ok, out) = gip(&d, &reg, &["--help"]);
    assert!(ok && out.contains("gip search"));
}
