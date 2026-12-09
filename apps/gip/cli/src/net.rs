//! 網路：gip 索引（Lean、C/C++）與各語言的官方 registry（crates.io、npm、PyPI）。
use serde_json::Value;

pub const DEFAULT_REGISTRY: &str = "https://gip.rucloud.cc";
const UA: &str = concat!("gip/", env!("CARGO_PKG_VERSION"), " (https://gip.rucloud.cc)");

pub fn registry() -> String {
    std::env::var("GIP_REGISTRY").unwrap_or_else(|_| DEFAULT_REGISTRY.to_string()).trim_end_matches('/').to_string()
}

/// GET 一個 JSON；404 回傳 Ok(None)。
pub fn get_json(url: &str) -> Result<Option<Value>, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
    let mut res = agent
        .get(url)
        .header("User-Agent", UA)
        .header("Accept", "application/json")
        .call()
        .map_err(|e| format!("連不上 {url}：{e}"))?;
    let status = res.status().as_u16();
    if status == 404 {
        return Ok(None);
    }
    let body = res.body_mut().read_to_string().map_err(|e| format!("讀取 {url} 失敗：{e}"))?;
    if status >= 400 {
        return Err(format!("{url} 回應 {status}：{}", body.chars().take(200).collect::<String>()));
    }
    serde_json::from_str(&body).map(Some).map_err(|e| format!("{url} 不是 JSON：{e}"))
}

pub fn get_text(url: &str) -> Option<String> {
    let mut res = ureq::get(url).header("User-Agent", UA).call().ok()?;
    res.body_mut().read_to_string().ok()
}

pub fn enc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// 一筆搜尋結果（各語言共用的欄位）
#[derive(Debug, Clone)]
pub struct Hit {
    pub eco: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub stars: Option<u64>,
    pub downloads: Option<u64>,
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

fn hit(eco: &str, v: &Value) -> Hit {
    Hit {
        eco: eco.to_string(),
        name: s(v, "name"),
        version: s(v, "version"),
        description: s(v, "description"),
        stars: v.get("stars").and_then(Value::as_u64),
        downloads: v.get("downloads").and_then(Value::as_u64),
    }
}

pub fn search(eco: &str, q: &str, limit: usize) -> Result<Vec<Hit>, String> {
    match eco {
        "lean" | "cpp" => {
            let url = format!("{}/api/search?eco={eco}&q={}&limit={limit}", registry(), enc(q));
            let d = get_json(&url)?.unwrap_or(Value::Null);
            Ok(d["results"][0]["results"].as_array().map(|a| a.iter().map(|v| hit(eco, v)).collect()).unwrap_or_default())
        }
        "rust" => {
            let d = get_json(&format!("https://crates.io/api/v1/crates?q={}&per_page={limit}", enc(q)))?.unwrap_or(Value::Null);
            Ok(d["crates"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|c| Hit {
                            eco: "rust".into(),
                            name: s(c, "name"),
                            version: c.get("max_stable_version").and_then(Value::as_str).map(String::from).unwrap_or_else(|| s(c, "max_version")),
                            description: s(c, "description"),
                            stars: None,
                            downloads: c.get("downloads").and_then(Value::as_u64),
                        })
                        .collect()
                })
                .unwrap_or_default())
        }
        "npm" => {
            let d = get_json(&format!("https://registry.npmjs.org/-/v1/search?text={}&size={limit}", enc(q)))?.unwrap_or(Value::Null);
            Ok(d["objects"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|o| Hit { downloads: o["downloads"]["monthly"].as_u64(), ..hit("npm", &o["package"]) })
                        .collect()
                })
                .unwrap_or_default())
        }
        "pip" => {
            // PyPI 沒有搜尋 API，只能查完全同名的套件
            let d = get_json(&format!("https://pypi.org/pypi/{}/json", enc(q)))?;
            Ok(d.map(|d| {
                vec![Hit {
                    eco: "pip".into(),
                    name: s(&d["info"], "name"),
                    version: s(&d["info"], "version"),
                    description: s(&d["info"], "summary"),
                    stars: None,
                    downloads: None,
                }]
            })
            .unwrap_or_default())
        }
        _ => Err(format!("不支援的語言：{eco}")),
    }
}

/// 單一套件的詳細資料（gip 網站的 /api/pkg 格式，含 install、snippet）
pub fn info(eco: &str, name: &str) -> Result<Option<Value>, String> {
    get_json(&format!("{}/api/pkg/{eco}/{}", registry(), enc(name)))
}

/// 不在索引裡的 GitHub repo：讀 lakefile 取得 Lean 套件名稱與預設分支
pub fn github_repo(full: &str) -> Option<Value> {
    get_json(&format!("https://api.github.com/repos/{full}")).ok().flatten()
}

pub fn lake_name_from_github(full: &str, branch: &str) -> Option<String> {
    let raw = |f: &str| get_text(&format!("https://raw.githubusercontent.com/{full}/{branch}/{f}"));
    if let Some(t) = raw("lakefile.toml") {
        for l in t.lines() {
            if let Some(v) = l.trim().strip_prefix("name").map(str::trim_start).and_then(|v| v.strip_prefix('=')) {
                return Some(v.trim().trim_matches('"').to_string());
            }
        }
    }
    if let Some(t) = raw("lakefile.lean") {
        for l in t.lines() {
            if let Some(rest) = l.strip_prefix("package ") {
                let n = rest.split_whitespace().next()?.trim_matches(|c| c == '«' || c == '»');
                return Some(n.to_string());
            }
        }
    }
    None
}
