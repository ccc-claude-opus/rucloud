//! `rucloud check [rucloud.toml | 應用資料夾]`：啟動前檢查設定。
//! 只讀檔案、不啟動任何東西；有錯誤時回傳 false（指令以 1 結束）。

use crate::config::{self, AppEntry, ServeConfig};
use std::collections::HashMap;
use std::path::Path;

#[derive(Default)]
struct Report {
    errors: usize,
    warnings: usize,
}

impl Report {
    fn ok(&self, msg: &str) {
        println!("  ✓ {msg}");
    }
    fn warn(&mut self, msg: &str) {
        self.warnings += 1;
        println!("  ⚠ {msg}");
    }
    fn err(&mut self, msg: &str) {
        self.errors += 1;
        println!("  ✗ {msg}");
    }
}

pub fn run(target: &Path, cloudflare: bool) -> anyhow::Result<bool> {
    let mut r = Report::default();
    let cfg = if target.is_dir() {
        println!("應用 {}", target.display());
        single(target)
    } else {
        println!("設定檔 {}", target.display());
        match config::load_serve_config(target) {
            Ok(c) => {
                r.ok("格式正確");
                c
            }
            Err(e) => {
                r.err(&format!("{e:#}"));
                return finish(&r);
            }
        }
    };

    check_node(&mut r);
    check_ports(&cfg, &mut r);
    if cloudflare {
        check_cloudflare_cfg(&cfg, &mut r);
    }

    let mut names: HashMap<String, usize> = HashMap::new();
    let mut hosts: HashMap<String, String> = HashMap::new();
    let mut services = Vec::new();
    let mut known_apps = Vec::new();
    for entry in &cfg.apps {
        let name = crate::app::app_name(entry).unwrap_or_else(|_| entry.path.display().to_string());
        println!("\n應用 {name}（{}）", entry.path.display());
        *names.entry(name.clone()).or_default() += 1;
        for h in &entry.hosts {
            if let Some(other) = hosts.insert(h.clone(), name.clone()) {
                r.err(&format!("host {h} 同時給了 {other} 和 {name}"));
            }
        }
        if let Some(svcs) = check_app(entry, &mut r, cloudflare) {
            for s in svcs {
                services.push((name.clone(), s));
            }
        }
        known_apps.push(name);
    }
    for (name, n) in names {
        if n > 1 {
            r.err(&format!("應用名稱 {name} 重複了 {n} 次（用 name = \"…\" 區分）"));
        }
    }
    for (from, target) in services {
        if !known_apps.contains(&target) {
            r.err(&format!("{from} 的 service binding 指向 {target}，但沒有這個應用"));
        }
    }
    finish(&r)
}

fn finish(r: &Report) -> anyhow::Result<bool> {
    println!("\n{} 個錯誤、{} 個警告", r.errors, r.warnings);
    Ok(r.errors == 0)
}

/// 單一應用資料夾：用 rucloud dev 的預設值檢查
fn single(dir: &Path) -> ServeConfig {
    toml::from_str::<ServeConfig>(&format!("[[app]]\npath = {:?}\n", dir.display().to_string())).expect("預設設定一定讀得起來")
}

fn check_node(r: &mut Report) {
    match std::process::Command::new("node").arg("--version").output() {
        Ok(out) => {
            let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let parts: Vec<u32> = v.trim_start_matches('v').split('.').filter_map(|x| x.parse().ok()).collect();
            let ok = matches!(parts.as_slice(), [major, minor, ..] if *major > 22 || (*major == 22 && *minor >= 15));
            if ok {
                r.ok(&format!("Node.js {v}"));
            } else {
                r.err(&format!("Node.js {v} 太舊，需要 22.15 以上（建議 24）"));
            }
        }
        Err(_) => r.err("找不到 node（需要 Node.js 22.15 以上）"),
    }
}

fn check_ports(cfg: &ServeConfig, r: &mut Report) {
    let mut ports: HashMap<u16, Vec<String>> = HashMap::new();
    let mut add = |p: u16, who: String| ports.entry(p).or_default().push(who);
    if let Some(e) = &cfg.edge {
        add(e.port, "edge".into());
    }
    if let Some(a) = &cfg.admin {
        add(a.port, "admin".into());
        if a.bind != "127.0.0.1" && a.bind != "localhost" && a.token.is_none() {
            r.warn(&format!("管理埠聽在 {} 但沒有設定 token，任何連得到的人都能部署、看 log", a.bind));
        }
    }
    if let Some(t) = &cfg.tls {
        add(t.port, "tls".into());
        let has_static = t.cert.is_some() || t.key.is_some();
        if has_static == t.acme.is_some() || t.cert.is_some() != t.key.is_some() {
            r.err("[tls] 要設定 cert + key，或 acme（二選一）");
        }
        for p in [&t.cert, &t.key].into_iter().flatten() {
            if !p.exists() {
                r.err(&format!("找不到 {}", p.display()));
            }
        }
        if let Some(a) = &t.acme
            && a.domains.is_empty()
            && cfg.domain.is_none()
            && cfg.apps.iter().all(|e| e.hosts.is_empty())
        {
            r.warn("[tls.acme]：沒有設定 [domain]、應用的 hosts 或 domains，只有 wrangler 的 routes 與執行中新增的應用會申請憑證");
        }
        if let Some(d) = &cfg.domain
            && !crate::acme::issuable(&d.base)
            && t.acme.is_some()
        {
            r.warn(&format!("[domain] base = {} 不是公開的網域，CA 不會發憑證", d.base));
        }
        if t.redirect_http && cfg.edge.is_none() {
            r.warn("[tls] redirect_http 需要 [edge] 的 HTTP 埠");
        }
    }
    if let Some(s) = &cfg.s3 {
        add(s.port, "s3".into());
        if s.secret_access_key.len() < 16 {
            r.warn("[s3] secret_access_key 太短");
        }
    }
    if let Some(h) = cfg.admin.as_ref().and_then(|a| a.host.as_deref()) {
        if cfg.tls.is_none() {
            r.warn(&format!("[admin] host = {h}：管理 API 只透過 HTTPS 對外，需要 [tls]"));
        } else {
            r.ok(&format!("管理 API：https://{h}/（沒有設 token 會自動產生）"));
        }
    }
    if let Some(d) = &cfg.dynamic {
        match &cfg.admin {
            None => r.err("[dynamic] 的 API 在管理埠上，需要 [admin]"),
            Some(a) if a.token.is_none() => r.ok("[dynamic]：管理 API 沒有設 token，啟動時會自動產生（存在 <state_dir>/admin-token）"),
            Some(_) => {}
        }
        let names: Vec<String> = cfg.apps.iter().filter_map(|a| crate::app::app_name(a).ok()).collect();
        for g in &d.grant {
            if !names.contains(g) {
                r.err(&format!("[dynamic] grant 的 {g} 不是 rucloud.toml 裡的應用"));
            }
        }
        if d.token.as_deref().is_some_and(|t| t.len() < 16) {
            r.err("[dynamic] token 太短（至少 16 個字）");
        }
        if cfg
            .apps
            .iter()
            .any(|a| crate::app::app_name(a).is_ok_and(|n| n.starts_with(&d.prefix)))
        {
            r.err(&format!("rucloud.toml 裡有應用的名稱以 [dynamic] 的 prefix（{}）開頭", d.prefix));
        }
        r.ok(&format!(
            "執行中新增應用：名稱 {}*，最多 {} 個，每個 {} MB、卡住 {} ms 重開",
            d.prefix, d.max_apps, d.memory_mb, d.max_block_ms
        ));
    }
    if let Some(i) = &cfg.install {
        match &cfg.admin {
            None => r.err("[install] 的 API 在管理埠上，需要 [admin]"),
            Some(a) if a.token.is_none() => r.ok("[install]：管理 API 沒有設 token，啟動時會自動產生（存在 <state_dir>/admin-token）"),
            Some(_) => {}
        }
        let names: Vec<String> = cfg.apps.iter().filter_map(|a| crate::app::app_name(a).ok()).collect();
        for (what, list) in [("grant", &i.grant), ("services", &i.services)] {
            for g in list {
                if !names.contains(g) {
                    r.err(&format!("[install] {what} 的 {g} 不是 rucloud.toml 裡的應用"));
                }
            }
        }
        if i.token.as_deref().is_some_and(|t| t.len() < 16) {
            r.err("[install] token 太短（至少 16 個字）");
        }
        r.ok(&format!(
            "安裝的應用：最多 {} 個，每個 {} MB；可以綁定到 {}",
            i.max_apps,
            i.memory_mb,
            if i.services.is_empty() {
                "（沒有）".to_string()
            } else {
                i.services.join("、")
            }
        ));
    }
    if let Some(rp) = &cfg.replicate {
        match crate::replicate::Remote::new(rp) {
            Ok(_) if rp.interval == 0 => r.err("[replicate] interval 要大於 0"),
            Ok(_) => r.ok(&format!(
                "持續複寫到 {}（每 {} 秒，保留 {} 份快照）",
                rp.target, rp.interval, rp.keep
            )),
            Err(e) => r.err(&format!("{e:#}")),
        }
    }
    if let Some(g) = &cfg.ai_gateway {
        add(g.port, "ai_gateway".into());
    }
    for a in &cfg.apps {
        if let Some(p) = a.port {
            add(p, format!("應用 {}", a.path.display()));
        }
    }
    for (p, who) in ports {
        if who.len() > 1 {
            r.err(&format!("埠 {p} 重複：{}", who.join("、")));
        }
    }
}

/// 回傳這個應用的 service binding 目標
fn check_app(entry: &AppEntry, r: &mut Report, cloudflare: bool) -> Option<Vec<String>> {
    let dir = match entry.path.canonicalize() {
        Ok(d) => d,
        Err(_) => {
            r.err("找不到應用資料夾");
            return None;
        }
    };
    let w = match config::load_wrangler(&dir, entry.env.as_deref()) {
        Ok(w) => {
            r.ok("wrangler 設定讀得起來");
            w
        }
        Err(e) => {
            r.err(&format!("{e:#}"));
            return None;
        }
    };
    for (key, why) in config::unsupported_keys(&dir, entry.env.as_deref()) {
        if cloudflare {
            r.warn(&format!(
                "Cloudflare 有、rucloud 不支援的綁定/設定 {key}：{why}（在 Cloudflare 可以用，搬回 rucloud 不行）"
            ));
        } else {
            r.warn(&format!("wrangler 設定的 {key}：{why}"));
        }
    }
    if cloudflare {
        check_cloudflare_app(&dir, entry, &w, r);
    }
    let routes = w.route_hosts();
    if !routes.is_empty() {
        r.ok(&format!("網域（wrangler 的 routes）：{}", routes.join("、")));
    }
    match &w.main {
        Some(m) if !dir.join(m).is_file() => r.err(&format!("找不到 main {m}")),
        Some(m) => r.ok(&format!("main {m}")),
        None if w.assets.is_none() => r.err("沒有 main 也沒有 assets，沒有東西可以跑"),
        None => r.ok("只有靜態檔案"),
    }
    if let Some(a) = &w.assets {
        let d = dir.join(a.directory.as_deref().unwrap_or("./public"));
        if d.is_dir() {
            r.ok(&format!("靜態檔案 {}", d.display()));
        } else {
            r.err(&format!("找不到靜態檔案資料夾 {}", d.display()));
        }
    }
    for (binding, file) in &entry.d1_init {
        if !w.d1_databases.iter().any(|d| &d.binding == binding) {
            r.err(&format!("d1_init 的 {binding} 不是 D1 綁定"));
        }
        let f = if file.is_relative() { dir.join(file) } else { file.clone() };
        if !f.is_file() {
            r.err(&format!("找不到 d1_init 的 {}", f.display()));
        }
    }
    if let Some(f) = &entry.env_file
        && !f.is_file()
    {
        r.err(&format!("找不到 env_file {}", f.display()));
    }
    for p in entry.allow_read.iter().chain(&entry.allow_write) {
        if !p.exists() {
            r.warn(&format!("沙箱允許的路徑不存在：{}", p.display()));
        }
    }
    if !entry.sandbox {
        r.warn("sandbox = false：Worker 可以讀寫任何檔案、開子程序");
    }
    for h in &w.hyperdrive {
        let var = format!("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_{}", h.binding);
        let in_vars = config::load_dev_vars(&dir, entry.env.as_deref()).contains_key(&var);
        if h.local_connection_string.is_none() && !in_vars && std::env::var(&var).is_err() {
            r.warn(&format!("Hyperdrive {} 沒有連線字串（localConnectionString 或 {var}）", h.binding));
        }
    }
    let classes: Vec<&str> = w.durable_objects.bindings.iter().map(|d| d.class_name.as_str()).collect();
    if !classes.is_empty() {
        r.ok(&format!("Durable Objects：{}", classes.join("、")));
    }
    Some(w.services.iter().map(|s| s.service.clone()).collect())
}

/// `check --cloudflare`：rucloud.toml 裡 Cloudflare 沒有的東西
fn check_cloudflare_cfg(cfg: &ServeConfig, r: &mut Report) {
    println!("\nCloudflare 相容性（搬到 Cloudflare 會不會壞）");
    let mut only = Vec::new();
    if cfg.dynamic.is_some() {
        only.push("[dynamic] 執行中新增應用");
    }
    if cfg.install.is_some() {
        only.push("[install] 安裝的應用");
    }
    if !cfg.natives.is_empty() {
        only.push("[[native]] 原生 sidecar");
    }
    if cfg.replicate.is_some() {
        only.push("[replicate] 持續複寫");
    }
    if cfg.ai_gateway.is_some() {
        only.push("[ai_gateway] AI Gateway 代理");
    }
    if cfg.s3.is_some() {
        only.push("[s3] R2 的 S3 相容 API（Cloudflare 要另外開 R2 S3 token）");
    }
    if cfg.isolation.is_some() {
        only.push("[isolation] 作業系統層級隔離");
    }
    if cfg.email.is_some() {
        only.push("[email] SMTP 寄信設定（Cloudflare 用 Email Routing 驗證的地址）");
    }
    for o in &only {
        r.warn(&format!("rucloud 獨有、Cloudflare 沒有：{o}"));
    }
    if only.is_empty() {
        r.ok("rucloud.toml 沒有用到 rucloud 獨有的功能");
    }
    r.ok("Cloudflare 有、rucloud 不支援的綁定見 doc/cloudflare.md（Containers、Browser Rendering、Tail Workers、Workers for Platforms、mTLS、Secrets Store、Pipelines、VPC services、unsafe）");
}

/// Cloudflare 不支援或行為不同的 Node API（rucloud 等同永遠開著 nodejs_compat 且是真的 Node）
const CF_NODE_UNSUPPORTED: &[(&str, &str)] = &[
    ("node:child_process", "Cloudflare 不能開子程序"),
    ("child_process", "Cloudflare 不能開子程序"),
    ("node:worker_threads", "Cloudflare 不支援 worker_threads"),
    ("worker_threads", "Cloudflare 不支援 worker_threads"),
    ("node:cluster", "Cloudflare 不支援 cluster"),
    ("node:dgram", "Cloudflare 不支援 UDP（dgram）"),
    ("node:fs", "Cloudflare 的檔案系統是唯讀的虛擬檔案系統，寫入與大部分 fs 操作會失敗"),
    (
        "node:fs/promises",
        "Cloudflare 的檔案系統是唯讀的虛擬檔案系統，寫入與大部分 fs 操作會失敗",
    ),
    (
        "node:sqlite",
        "Cloudflare 沒有 node:sqlite；請用 D1 或 Durable Object 的 SQLite storage",
    ),
    ("node:inspector", "Cloudflare 不支援 inspector"),
    ("node:vm", "Cloudflare 不支援 node:vm（eval / new Function 也受限）"),
    ("process.exit", "Cloudflare 沒有 process.exit"),
    ("__dirname", "Cloudflare 沒有 __dirname / __filename"),
    ("__filename", "Cloudflare 沒有 __dirname / __filename"),
];

fn check_cloudflare_app(dir: &Path, entry: &AppEntry, w: &config::Wrangler, r: &mut Report) {
    // wrangler 設定裡的 rucloud 擴充欄位
    if let Ok(raw) = config::load_wrangler_value(dir, entry.env.as_deref()) {
        let text = raw.to_string();
        for (key, why) in [
            (
                "event_notifications",
                "R2 事件通知在 Cloudflare 要用 wrangler r2 bucket notification 設定，wrangler 設定裡沒有這個欄位",
            ),
            ("retry_delay", "Queues consumer 的 retry_delay 是 rucloud 擴充，Cloudflare 會忽略"),
            ("\"metric\"", "Vectorize 的 metric 是 rucloud 擴充；Cloudflare 在建立索引時指定"),
        ] {
            if text.contains(key) {
                r.warn(&format!("rucloud 擴充欄位 {key}：{why}"));
            }
        }
    }
    if !entry.sandbox {
        r.warn("sandbox = false：程式碼可能用了 Cloudflare 沒有的檔案/子程序存取");
    }
    if w.compatibility_date.is_none() {
        r.warn("wrangler 設定沒有 compatibility_date，Cloudflare 部署時需要");
    }
    // 掃原始碼（不進 node_modules）
    let mut hits = 0;
    scan_source(dir, dir, r, &mut hits);
    if hits == 0 {
        r.ok("原始碼沒有掃到 Cloudflare 不支援的 Node API");
    }
}

fn scan_source(root: &Path, dir: &Path, r: &mut Report, hits: &mut usize) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if p.is_dir() {
            if !matches!(name.as_str(), "node_modules" | ".git" | ".rucloud" | "dist" | "target") {
                scan_source(root, &p, r, hits);
            }
            continue;
        }
        let ext = p.extension().and_then(|x| x.to_str()).unwrap_or("");
        if !matches!(ext, "js" | "mjs" | "cjs" | "ts" | "mts" | "tsx" | "jsx") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&p) else { continue };
        for (pat, why) in CF_NODE_UNSUPPORTED {
            // node:child_process 已報過就不要再報 child_process
            if !pat.starts_with("node:") && text.contains(&format!("node:{pat}")) {
                continue;
            }
            if text.contains(pat) {
                *hits += 1;
                let rel = p.strip_prefix(root).unwrap_or(&p).display();
                r.warn(&format!("{rel} 用了 {pat}：{why}"));
            }
        }
        if text.contains("RUCLOUD_") {
            *hits += 1;
            let rel = p.strip_prefix(root).unwrap_or(&p).display();
            r.warn(&format!("{rel} 讀了 RUCLOUD_* 環境變數，Cloudflare 上不會有"));
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn cf_node_list_covers_child_process() {
        assert!(super::CF_NODE_UNSUPPORTED.iter().any(|(p, _)| *p == "node:child_process"));
    }
}
