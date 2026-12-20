//! 把所有元件組起來：綁定 API、各應用的閘道、排程、佇列消費者、DO 鬧鐘、開發模式的熱重載。

use crate::app::{App, Ctx, Slot};
use crate::bindings::{self, Hub};
use crate::config::ServeConfig;
use crate::gateway;
use crate::queues::Queues;
use anyhow::{Context, Result};
use axum::Router;
use axum::routing::any;
use serde_json::json;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

const HOST_JS: &str = include_str!("../runtime/host.mjs");
const WORKERS_JS: &str = include_str!("../runtime/cloudflare-workers.mjs");
const REWRITER_JS: &str = include_str!("../runtime/html-rewriter.mjs");
const SOCKETS_JS: &str = include_str!("../runtime/cloudflare-sockets.mjs");
const EMAIL_JS: &str = include_str!("../runtime/cloudflare-email.mjs");

/// 把內嵌的 JS 執行環境寫到 state 資料夾，回傳 host.mjs 的路徑
fn write_runtime(state_root: &Path) -> Result<PathBuf> {
    let dir = state_root.join("runtime");
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("host.mjs"), HOST_JS)?;
    std::fs::write(dir.join("cloudflare-workers.mjs"), WORKERS_JS)?;
    std::fs::write(dir.join("html-rewriter.mjs"), REWRITER_JS)?;
    std::fs::write(dir.join("cloudflare-sockets.mjs"), SOCKETS_JS)?;
    std::fs::write(dir.join("cloudflare-email.mjs"), EMAIL_JS)?;
    Ok(dir.join("host.mjs").canonicalize()?)
}

/// 資料夾格式的版本：之後格式有變時用來自動轉換，或拒絕用舊版 rucloud 開新格式的資料
pub const STATE_FORMAT: u32 = 1;

fn check_state_format(state_root: &Path) -> Result<()> {
    let f = state_root.join("VERSION");
    match std::fs::read_to_string(&f) {
        Ok(v) => {
            let v: u32 = v.trim().parse().with_context(|| format!("{} 的內容不對", f.display()))?;
            if v > STATE_FORMAT {
                anyhow::bail!(
                    "{} 是新版 rucloud 寫的資料（格式 {v}），這版只認得到 {STATE_FORMAT}；請升級 rucloud",
                    state_root.display()
                );
            }
        }
        Err(_) => std::fs::write(&f, format!("{STATE_FORMAT}\n"))?,
    }
    Ok(())
}

pub async fn run(cfg: ServeConfig, dev: bool) -> Result<()> {
    crate::proxy::init(&cfg.trusted_proxies)?;
    std::fs::create_dir_all(&cfg.state_dir)?;
    let state_root = cfg.state_dir.canonicalize()?;
    check_state_format(&state_root)?;
    let host_js = write_runtime(&state_root)?;

    // rucloud 與 Worker 程序之間的 Unix socket（不是本機任何程式都連得到的 TCP 埠）。
    // 路徑要短：macOS 的 Unix socket 路徑上限是 104 bytes
    let sock_dir = std::env::temp_dir().join(format!("rucloud-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&sock_dir);
    std::fs::create_dir_all(&sock_dir)?;
    #[cfg(unix)]
    std::fs::set_permissions(&sock_dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    let bind_listener = tokio::net::UnixListener::bind(sock_dir.join("bindings.sock"))?;
    let sandbox = crate::sandbox::Sandbox::detect(cfg.isolation.as_ref(), dev, &sock_dir)?;
    if let Some(sb) = &sandbox {
        sb.check_reachable(&state_root);
    }
    #[cfg(unix)]
    if let Some((_, gid)) = sandbox.as_ref().and_then(|s| s.user) {
        // 換了使用者的 Worker 也要進得了 socket 資料夾、連得到綁定 API（不能列出資料夾的內容）
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&sock_dir, std::fs::Permissions::from_mode(0o711))?;
        std::os::unix::fs::chown(sock_dir.join("bindings.sock"), None, Some(gid))?;
        std::fs::set_permissions(sock_dir.join("bindings.sock"), std::fs::Permissions::from_mode(0o660))?;
    }
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(256)
        .tcp_nodelay(true)
        .build()?;

    // [dynamic]：管理 API 一定要有 token（產生的程式碼連得到本機的管理埠）；沒設就自動產生並存起來
    let mut cfg = cfg;
    let mut granted = std::collections::BTreeMap::new();
    // [admin] host（管理 API 透過 HTTPS 對外）也一定要有 token
    if cfg.dynamic.is_some() || cfg.install.is_some() || cfg.admin.as_ref().is_some_and(|a| a.host.is_some()) {
        let admin = cfg.admin.as_mut().context("[dynamic]、[install] 的 API 在管理埠上，需要 [admin]")?;
        if admin.token.is_none() {
            let path = state_root.join("admin-token");
            let token = match std::fs::read_to_string(&path) {
                Ok(t) if t.trim().len() >= 16 => t.trim().to_string(),
                _ => {
                    let t = format!("{:032x}", rand::random::<u128>());
                    std::fs::write(&path, &t)?;
                    #[cfg(unix)]
                    std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
                    t
                }
            };
            tracing::info!("管理 API 的 token 在 {}", path.display());
            admin.token = Some(token);
        }
    }
    if let Some(d) = &mut cfg.dynamic {
        let admin = cfg.admin.as_ref().context("[dynamic] 的 API 在管理埠上，需要 [admin]")?;
        let token = d.token.get_or_insert_with(|| format!("{:032x}", rand::random::<u128>())).clone();
        let url = format!("http://127.0.0.1:{}", admin.port);
        for name in &d.grant {
            granted.insert(
                name.clone(),
                std::collections::BTreeMap::from([
                    ("RUCLOUD_ADMIN_URL".to_string(), url.clone()),
                    ("RUCLOUD_DYNAMIC_TOKEN".to_string(), token.clone()),
                ]),
            );
        }
    }
    if let Some(i) = &mut cfg.install {
        let admin = cfg.admin.as_ref().context("[install] 的 API 在管理埠上，需要 [admin]")?;
        let token = i.token.get_or_insert_with(|| format!("{:032x}", rand::random::<u128>())).clone();
        let url = format!("http://127.0.0.1:{}", admin.port);
        for name in &i.grant {
            let env: &mut std::collections::BTreeMap<String, String> = granted.entry(name.clone()).or_default();
            env.insert("RUCLOUD_ADMIN_URL".to_string(), url.clone());
            env.insert("RUCLOUD_INSTALL_TOKEN".to_string(), token.clone());
        }
    }
    let cfg = cfg;

    let ctx = Ctx {
        state_root: state_root.clone(),
        node: cfg.node.clone(),
        host_js: host_js.clone(),
        sock_dir: sock_dir.clone(),
        sandbox,
        http,
        dev,
        granted: Arc::new(granted),
        idle_timeout_secs: cfg.idle_timeout_secs,
    };
    let mut apps: Vec<(Arc<Slot>, &crate::config::AppEntry)> = Vec::new();
    for entry in &cfg.apps {
        let name = crate::app::app_name(entry)?;
        if apps.iter().any(|(a, _)| a.name == name) {
            anyhow::bail!("應用名稱重複：{name}");
        }
        let code = crate::deploy::code_dir(&ctx, &name, &entry.path);
        apps.push((Slot::create(entry, &ctx, &code)?, entry));
    }

    let queues = Arc::new(Queues::open(&state_root.join("queues.sqlite"))?);
    let analytics = Arc::new(crate::analytics::Analytics::open(&state_root.join("analytics.sqlite"))?);
    {
        let a = analytics.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(3600));
            loop {
                tick.tick().await;
                let a = a.clone();
                let _ = tokio::task::spawn_blocking(move || a.purge_old()).await;
            }
        });
    }
    let registry = Arc::new(crate::registry::Registry::new(cfg.domain.clone()));
    if let Some(h) = cfg.admin.as_ref().and_then(|a| a.host.as_deref()) {
        registry.reserve(h);
    }
    for (slot, _) in &apps {
        registry.insert(slot.clone(), crate::registry::Kind::Config)?;
    }
    for n in &cfg.natives {
        registry.insert_native(crate::native::Native::new(n.clone())?)?;
    }
    let mailer = Arc::new(crate::email::Mailer::open(&state_root, cfg.email.clone())?);
    let ai = Arc::new(crate::ai::Ai::open(&state_root, cfg.ai.clone())?);
    let hub = Arc::new(Hub {
        apps: registry.clone(),
        queues: queues.clone(),
        analytics: analytics.clone(),
        mailer: mailer.clone(),
        ai: ai.clone(),
    });
    // 綁定 API 不參與優雅關閉：還在處理的請求可能需要它，程序結束時才停
    tokio::spawn(async move { axum::serve(bind_listener, bindings::router(hub)).await });

    // 對外的伺服器都掛在 shutdown 上：收到 SIGTERM 就停止收新連線，等進行中的請求做完
    let shutdown = tokio_util::sync::CancellationToken::new();
    for native in registry.natives() {
        let host = match &cfg.domain {
            Some(d) => format!("{}.{}", native.name(), d.base),
            None => format!("{}.localhost", native.name()),
        };
        tracing::info!("[native:{}] {}（127.0.0.1:{}）", native.name(), host, native.cfg.port);
        tokio::spawn(native.supervise(shutdown.clone()));
    }
    let mut servers: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    macro_rules! serve {
        ($listener:expr, $svc:expr) => {{
            let stop = shutdown.clone();
            let (listener, svc) = ($listener, $svc);
            servers.push(tokio::spawn(async move {
                let _ = axum::serve(listener, svc).with_graceful_shutdown(stop.cancelled_owned()).await;
            }));
        }};
    }
    for (slot, entry) in &apps {
        let app = slot.get();
        // edge 依 Host 分派：每個應用都能用 <名稱>.localhost（有 [domain] 時是 <名稱>.<base>）進來
        let host = match &cfg.domain {
            Some(d) => format!("{}.{}", slot.name, d.base),
            None => format!("{}.localhost", slot.name),
        };
        let edge_url = cfg
            .edge
            .as_ref()
            .filter(|_| cfg.tls.as_ref().is_none_or(|t| !t.redirect_http))
            .map(|e| format!("http://{host}:{}", e.port));
        if let Some(port) = entry.port {
            let addr: SocketAddr = format!("{}:{port}", cfg.bind).parse().context("bind 位址不對")?;
            let listener = tokio::net::TcpListener::bind(addr)
                .await
                .with_context(|| format!("無法監聽 {addr}"))?;
            let router = compressed(
                Router::new().fallback(any(gateway::app_handler)).with_state(slot.clone()),
                cfg.compression,
            );
            serve!(listener, router.into_make_service_with_connect_info::<SocketAddr>());
            let shown = if cfg.bind == "0.0.0.0" {
                "localhost".to_string()
            } else {
                cfg.bind.clone()
            };
            match &edge_url {
                Some(u) => tracing::info!("[{}] http://{shown}:{port}、{u}  ({})", slot.name, app.dir.display()),
                None => tracing::info!("[{}] http://{shown}:{port}  ({})", slot.name, app.dir.display()),
            }
        } else if let Some(u) = &edge_url {
            // 沒有 port 的應用只從 edge（依 Host 分派）進來
            tracing::info!("[{}] edge：{u}  ({})", slot.name, app.dir.display());
        }
        crate::deploy::restart_background(slot, &app, &queues);
        tokio::spawn(crate::workflows::run_loop(slot.clone(), slot.shared.workflows.clone()));
    }
    let draining = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let deployer = Arc::new(crate::deploy::Deployer {
        ctx: ctx.clone(),
        registry: registry.clone(),
        queues: queues.clone(),
        grace: Duration::from_secs(cfg.shutdown_timeout),
        dynamic: cfg.dynamic.clone(),
        install: cfg.install.clone(),
        dynamic_lock: Default::default(),
    });
    // 上次執行中新增的應用（部署時自動新增的、[dynamic] 的）
    deployer.load_runtime_apps().await;
    let mut admin_router: Option<Router> = None;
    if let Some(admin_cfg) = cfg.admin.clone() {
        let addr: SocketAddr = format!("{}:{}", admin_cfg.bind, admin_cfg.port).parse()?;
        let admin = Arc::new(crate::admin::Admin {
            apps: registry.clone(),
            queues: queues.clone(),
            token: admin_cfg.token.clone(),
            draining: draining.clone(),
            dynamic_token: cfg.dynamic.as_ref().and_then(|d| d.token.clone()),
            dynamic_prefix: cfg.dynamic.as_ref().map(|d| d.prefix.clone()),
            install_token: cfg.install.as_ref().and_then(|i| i.token.clone()),
            deployer: deployer.clone(),
            analytics: analytics.clone(),
            mailer: mailer.clone(),
            ai: ai.clone(),
        });
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .with_context(|| format!("無法監聽 {addr}"))?;
        // 管理埠不掛 shutdown：關閉期間 /health 回 503，負載平衡器才知道要把流量移走
        let router = crate::admin::router(admin);
        admin_router = Some(router.clone());
        tokio::spawn(async move { axum::serve(listener, router).await });
        tracing::info!("管理埠：http://{addr}（/health、/metrics、/apps/<應用>/tail）");
    }

    let edge_router = compressed(
        Router::new().fallback(any(gateway::edge_handler)).with_state(registry.clone()),
        cfg.compression,
    );
    if let Some(tls_cfg) = cfg.tls.clone() {
        // [admin] host：這個網域的 HTTPS 請求交給管理 API（只走 HTTPS，token 不會明文傳送）
        let mut https_router = edge_router.clone();
        if let (Some(host), Some(ar)) = (cfg.admin.as_ref().and_then(|a| a.host.clone()), admin_router.clone()) {
            https_router = https_router.layer(axum::middleware::from_fn(
                move |req: axum::extract::Request, next: axum::middleware::Next| {
                    let (host, ar) = (host.clone(), ar.clone());
                    async move {
                        if gateway::request_host(&req).eq_ignore_ascii_case(&host) {
                            use tower::ServiceExt;
                            return match ar.oneshot(req).await {
                                Ok(r) => r,
                                Err(e) => match e {},
                            };
                        }
                        next.run(req).await
                    }
                },
            ));
        }
        servers.push(crate::tls::serve(tls_cfg, &cfg.bind, &state_root, https_router, shutdown.clone(), registry.clone()).await?);
    }
    if let Some(edge) = &cfg.edge {
        let addr: SocketAddr = format!("{}:{}", cfg.bind, edge.port).parse()?;
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .with_context(|| format!("無法監聽 {addr}"))?;
        match cfg.tls.as_ref().filter(|t| t.redirect_http) {
            Some(t) => {
                let port = t.port;
                let router = Router::new().fallback(any(move |req: axum::extract::Request| to_https(req, port)));
                serve!(listener, router.into_make_service_with_connect_info::<SocketAddr>());
                tracing::info!("edge：http://…:{} 全部轉址到 HTTPS", edge.port);
            }
            None => {
                serve!(listener, edge_router.into_make_service_with_connect_info::<SocketAddr>());
                tracing::info!("edge：http://<應用名稱>.localhost:{}（依 Host 分派）", edge.port);
            }
        }
    }
    if let Some(gw_cfg) = cfg.ai_gateway.clone() {
        let addr: SocketAddr = format!("{}:{}", cfg.bind, gw_cfg.port).parse()?;
        let gw = crate::ai_gateway::Gateway::new(gw_cfg, &state_root)?;
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .with_context(|| format!("無法監聽 {addr}"))?;
        serve!(listener, crate::ai_gateway::router(gw));
        tracing::info!("AI Gateway：http://{addr}/<gateway>/<provider>/...");
    }

    if let Some(s3_cfg) = cfg.s3.clone() {
        let addr: SocketAddr = format!("{}:{}", cfg.bind, s3_cfg.port).parse()?;
        let all: Vec<Arc<Slot>> = apps.iter().map(|(a, _)| a.clone()).collect();
        let s3 = crate::s3::S3::new(s3_cfg, all, queues.clone());
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .with_context(|| format!("無法監聽 {addr}"))?;
        serve!(listener, crate::s3::router(s3));
        tracing::info!("R2 的 S3 API：http://{addr}（path-style）");
    }

    let replica = cfg
        .replicate
        .clone()
        .map(|r| tokio::spawn(crate::replicate::run_loop(state_root.clone(), r, shutdown.clone())));

    wait_for_signal().await;
    tracing::info!("收到結束訊號：停止接受新請求，最多等 {} 秒讓進行中的請求做完", cfg.shutdown_timeout);
    draining.store(true, std::sync::atomic::Ordering::Relaxed);
    shutdown.cancel();
    let drained = tokio::time::timeout(Duration::from_secs(cfg.shutdown_timeout), futures_util::future::join_all(servers)).await;
    if drained.is_err() {
        tracing::warn!("還有請求沒做完，強制結束");
    }
    for (_, slot) in registry.all() {
        slot.background.lock().unwrap().cancel();
        if let Some(pool) = &slot.get().pool {
            pool.stop();
        }
        slot.shared.logs.flush();
    }
    // 最後一輪複寫（把關閉前的寫入也送出去）
    if let Some(r) = replica
        && tokio::time::timeout(Duration::from_secs(cfg.shutdown_timeout), r).await.is_err()
    {
        tracing::warn!("最後一輪複寫沒在時間內完成");
    }
    // 讓 Worker 程序有時間收到 kill
    tokio::time::sleep(Duration::from_millis(200)).await;
    let _ = std::fs::remove_dir_all(&sock_dir);
    tracing::info!("已結束");
    Ok(())
}

/// 回應壓縮（gzip、brotli）。101（WebSocket）、SSE、圖片等不壓
fn compressed(r: Router, on: bool) -> Router {
    if !on {
        return r;
    }
    use tower_http::compression::predicate::{DefaultPredicate, Predicate};
    let not_upgrade = |status: axum::http::StatusCode, _: axum::http::Version, _: &axum::http::HeaderMap, _: &axum::http::Extensions| {
        status != axum::http::StatusCode::SWITCHING_PROTOCOLS
    };
    r.layer(tower_http::compression::CompressionLayer::new().compress_when(DefaultPredicate::new().and(not_upgrade)))
}

/// HTTP → HTTPS 轉址（308 保留方法與內容）
async fn to_https(req: axum::extract::Request, port: u16) -> axum::response::Response {
    use axum::response::IntoResponse;
    let host = req
        .headers()
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("localhost");
    let host = host
        .rsplit_once(':')
        .filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit()))
        .map(|(h, _)| h)
        .unwrap_or(host);
    let port = if port == 443 { String::new() } else { format!(":{port}") };
    let pq = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
    (
        axum::http::StatusCode::PERMANENT_REDIRECT,
        [(axum::http::header::LOCATION, format!("https://{host}{port}{pq}"))],
    )
        .into_response()
}

async fn wait_for_signal() {
    #[cfg(unix)]
    {
        let mut term = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(t) => t,
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

/// Cron Triggers：5 欄位的 cron（UTC），到時間呼叫 scheduled()
pub async fn cron_loop(app: Arc<App>, expr: String) {
    let schedule = match cron::Schedule::from_str(&format!("0 {expr}")) {
        Ok(s) => s,
        Err(e) => {
            tracing::error!("[{}] cron 格式不對 {expr:?}：{e}", app.name);
            return;
        }
    };
    tracing::info!("[{}] 排程 {expr}", app.name);
    for next in schedule.upcoming(chrono::Utc) {
        let wait = (next - chrono::Utc::now()).to_std().unwrap_or_default();
        tokio::time::sleep(wait).await;
        let body = json!({ "cron": expr, "scheduledTime": next.timestamp_millis() });
        if let Err(e) = gateway::invoke(&app, "scheduled", &body).await {
            tracing::error!("[{}] 排程 {expr} 執行失敗：{e:#}", app.name);
        }
    }
}

/// Durable Object 鬧鐘：到期就呼叫該物件的 alarm()，失敗 10 秒後重試
pub async fn alarm_loop(app: Arc<App>) {
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    loop {
        tick.tick().await;
        let now = chrono::Utc::now().timestamp_millis();
        let store = app.durable.clone();
        let due = tokio::task::spawn_blocking(move || store.take_due_alarms(now))
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or_default();
        for (ns, id, _) in due {
            let app = app.clone();
            tokio::spawn(async move {
                let extra = [("x-rucloud-do-ns", ns.clone()), ("x-rucloud-do-id", id.clone())];
                if let Err(e) = gateway::invoke_on(&app, Some(App::do_affinity(&id)), "alarm", &json!({}), &extra).await {
                    tracing::error!("[{}] {ns} 的 alarm() 失敗：{e:#}", app.name);
                    let at = chrono::Utc::now().timestamp_millis() + 10_000;
                    let _ = app.durable.op(&ns, &id, &json!({ "op": "setAlarm", "at": at }));
                }
            });
        }
    }
}

pub async fn purge_loop(app: Arc<App>) {
    let mut tick = tokio::time::interval(Duration::from_secs(300));
    loop {
        tick.tick().await;
        let kv = app.kv.clone();
        let _ = tokio::task::spawn_blocking(move || kv.purge_expired()).await;
    }
}

/// 開發模式：Worker 程式碼（main 所在資料夾）有變動就重開程序
pub async fn watch_loop(app: Arc<App>) {
    let Some(pool) = app.pool.clone() else { return };
    let Some(main) = app.cfg.main.as_ref() else { return };
    let root = app.dir.join(main).parent().map(Path::to_path_buf).unwrap_or(app.dir.clone());
    let mut last = fingerprint(&root);
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let now = fingerprint(&root);
        if now != last {
            last = now;
            pool.restart();
        }
    }
}

fn fingerprint(dir: &Path) -> (u64, u128) {
    let mut count = 0;
    let mut sum = 0u128;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let name = e.file_name();
            if matches!(name.to_str(), Some("node_modules" | ".git" | ".wrangler" | ".rucloud")) {
                continue;
            }
            let Ok(meta) = e.metadata() else { continue };
            if meta.is_dir() {
                stack.push(e.path());
            } else {
                count += 1;
                sum += meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
            }
        }
    }
    (count, sum)
}
