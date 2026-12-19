//! 原生 sidecar（`[[native]]`，rucloud 擴充，Cloudflare 沒有）：站長自己部署的原生程式
//! （rubook、leanbook、rusearch 原生版…）由 rucloud 啟動、監督、健康檢查、掛了重啟，
//! 並以子網域（`<名稱>.<base>` 或 hosts）反向代理進去。
//!
//! 安全邊界：只有 rucloud.toml 裡寫死的指令會被執行（argv 陣列，不經 shell），
//! [install] / [dynamic] 的不可信應用不能宣告 native。程式聽 127.0.0.1:<port>，
//! 對外只經 rucloud 閘道（TLS、Host 分派都和 Worker 應用一樣）。
//! 原型限制：WebSocket upgrade 尚未轉接（一般 HTTP 串流可以）。

use anyhow::{Context, Result, bail};
use axum::body::Body;
use axum::extract::Request;
use axum::http::{Response, StatusCode, header};
use axum::response::IntoResponse;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Debug, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct NativeCfg {
    pub name: String,
    /// 指令與參數（argv，不經 shell）：command = ["rubook", "--port", "8766"]
    pub command: Vec<String>,
    /// 工作資料夾（相對路徑以 rucloud.toml 所在資料夾為準）
    pub cwd: Option<PathBuf>,
    /// 程式自己聽的本機埠；rucloud 會把 PORT 環境變數設成這個值
    pub port: u16,
    #[serde(default)]
    pub hosts: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// 健康檢查路徑（GET 回 2xx/3xx 算活著）
    #[serde(default = "health_path")]
    pub health_path: String,
    /// 程序結束後自動重啟（退避 1 秒起、上限 30 秒）
    #[serde(default = "yes")]
    pub restart: bool,
}

fn health_path() -> String {
    "/".into()
}
fn yes() -> bool {
    true
}

pub struct Native {
    pub cfg: NativeCfg,
    healthy: AtomicBool,
    restarts: AtomicU64,
    http: reqwest::Client,
}

const HOP_BY_HOP: [&str; 8] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

impl Native {
    pub fn new(cfg: NativeCfg) -> Result<Arc<Self>> {
        if cfg.name.is_empty() || !cfg.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            bail!("[[native]] name 只能用英數字與 -：{}", cfg.name);
        }
        if cfg.command.is_empty() {
            bail!("[[native]] {} 的 command 不能是空的", cfg.name);
        }
        if cfg.port == 0 {
            bail!("[[native]] {} 的 port 不能是 0", cfg.name);
        }
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .tcp_nodelay(true)
            .build()?;
        Ok(Arc::new(Native {
            cfg,
            healthy: AtomicBool::new(false),
            restarts: AtomicU64::new(0),
            http,
        }))
    }

    pub fn name(&self) -> &str {
        &self.cfg.name
    }

    // 之後管理 API 用；目前健康狀態只寫 log
    #[allow(dead_code)]
    pub fn healthy(&self) -> bool {
        self.healthy.load(Ordering::Relaxed)
    }

    /// 監督迴圈：啟動 → 等結束 → （restart 時）退避後重啟；shutdown 時殺掉子程序。
    /// 健康檢查和監督並行，結果只影響 healthy 旗標（log 與之後的管理 API 用）。
    pub async fn supervise(self: Arc<Self>, shutdown: tokio_util::sync::CancellationToken) {
        let health = {
            let me = self.clone();
            let stop = shutdown.clone();
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_secs(5));
                loop {
                    tokio::select! {
                        _ = stop.cancelled() => break,
                        _ = tick.tick() => {
                            let ok = me.check_health().await;
                            if ok != me.healthy.swap(ok, Ordering::Relaxed) {
                                tracing::info!("[native:{}] 健康檢查{}", me.cfg.name, if ok { "通過" } else { "失敗" });
                            }
                        }
                    }
                }
            })
        };
        let mut backoff = Duration::from_secs(1);
        loop {
            if shutdown.is_cancelled() {
                break;
            }
            match self.spawn() {
                Ok(mut child) => {
                    tracing::info!(
                        "[native:{}] 已啟動（pid {:?}，127.0.0.1:{}）",
                        self.cfg.name,
                        child.id(),
                        self.cfg.port
                    );
                    tokio::select! {
                        status = child.wait() => {
                            self.healthy.store(false, Ordering::Relaxed);
                            match status {
                                Ok(s) => tracing::warn!("[native:{}] 程序結束：{s}", self.cfg.name),
                                Err(e) => tracing::warn!("[native:{}] 等待程序失敗：{e}", self.cfg.name),
                            }
                        }
                        _ = shutdown.cancelled() => {
                            let _ = child.kill().await;
                            break;
                        }
                    }
                }
                Err(e) => {
                    self.healthy.store(false, Ordering::Relaxed);
                    tracing::warn!("[native:{}] 啟動失敗：{e:#}", self.cfg.name);
                }
            }
            if !self.cfg.restart || shutdown.is_cancelled() {
                break;
            }
            self.restarts.fetch_add(1, Ordering::Relaxed);
            tokio::select! {
                _ = tokio::time::sleep(backoff) => {}
                _ = shutdown.cancelled() => break,
            }
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
        health.abort();
    }

    fn spawn(&self) -> Result<tokio::process::Child> {
        let mut cmd = tokio::process::Command::new(&self.cfg.command[0]);
        cmd.args(&self.cfg.command[1..])
            .env("PORT", self.cfg.port.to_string())
            .envs(&self.cfg.env)
            .kill_on_drop(true);
        if let Some(cwd) = &self.cfg.cwd {
            cmd.current_dir(cwd);
        }
        cmd.spawn().with_context(|| format!("無法啟動 {}", self.cfg.command.join(" ")))
    }

    async fn check_health(&self) -> bool {
        let addr = format!("127.0.0.1:{}", self.cfg.port);
        let Ok(Ok(mut s)) = tokio::time::timeout(Duration::from_secs(2), tokio::net::TcpStream::connect(&addr)).await else {
            return false;
        };
        let req = format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            self.cfg.health_path
        );
        if s.write_all(req.as_bytes()).await.is_err() {
            return false;
        }
        let mut buf = [0u8; 64];
        match tokio::time::timeout(Duration::from_secs(2), s.read(&mut buf)).await {
            Ok(Ok(n)) if n > 12 => {
                let head = String::from_utf8_lossy(&buf[..n]);
                head.split_whitespace()
                    .nth(1)
                    .and_then(|c| c.parse::<u16>().ok())
                    .is_some_and(|c| c < 400)
            }
            _ => false,
        }
    }

    /// 反向代理到 127.0.0.1:<port>（串流進、串流出）
    pub async fn proxy(&self, req: Request, peer: SocketAddr) -> Response<Body> {
        let pq = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
        let url = format!("http://127.0.0.1:{}{pq}", self.cfg.port);
        let (parts, body) = req.into_parts();
        let mut rb = self.http.request(parts.method.clone(), &url);
        for (k, v) in parts.headers.iter() {
            if k == header::HOST || HOP_BY_HOP.contains(&k.as_str()) || k.as_str().starts_with("x-rucloud-") {
                continue;
            }
            rb = rb.header(k, v);
        }
        rb = rb.header("x-forwarded-for", peer.ip().to_string()).header(
            "x-forwarded-proto",
            if parts.extensions.get::<crate::gateway::ViaTls>().is_some() {
                "https"
            } else {
                "http"
            },
        );
        if let Some(h) = parts.headers.get(header::HOST) {
            rb = rb.header("x-forwarded-host", h);
        }
        rb = rb.body(reqwest::Body::wrap_stream(body.into_data_stream()));
        match rb.send().await {
            Ok(resp) => {
                let mut out = Response::builder().status(resp.status());
                for (k, v) in resp.headers().iter() {
                    if !HOP_BY_HOP.contains(&k.as_str()) {
                        out = out.header(k, v);
                    }
                }
                out.body(Body::from_stream(resp.bytes_stream()))
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
            }
            Err(e) => (
                StatusCode::BAD_GATEWAY,
                format!(
                    "rucloud：native 應用 {} 連不上（127.0.0.1:{}）：{e}\n",
                    self.cfg.name, self.cfg.port
                ),
            )
                .into_response(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> NativeCfg {
        NativeCfg {
            name: "rubook".into(),
            command: vec!["rubook".into(), "--port".into(), "8766".into()],
            cwd: None,
            port: 8766,
            hosts: vec![],
            env: BTreeMap::new(),
            health_path: "/".into(),
            restart: true,
        }
    }

    #[test]
    fn validates_cfg() {
        assert!(Native::new(cfg()).is_ok());
        let mut c = cfg();
        c.command.clear();
        assert!(Native::new(c).is_err());
        let mut c = cfg();
        c.name = "bad name!".into();
        assert!(Native::new(c).is_err());
    }

    #[tokio::test]
    async fn supervises_and_proxies() {
        // 用 python3 起一個最小 HTTP server 當 native 程式
        let port = 18766;
        let mut c = cfg();
        c.name = "py".into();
        c.command = vec![
            "python3".into(),
            "-c".into(),
            format!(
                "from http.server import HTTPServer,BaseHTTPRequestHandler\nclass H(BaseHTTPRequestHandler):\n def do_GET(self):\n  b=b'native-ok'\n  self.send_response(200);self.send_header('content-length',str(len(b)));self.end_headers();self.wfile.write(b)\n def log_message(self,*a): pass\nHTTPServer(('127.0.0.1',{port}),H).serve_forever()"
            ),
        ];
        c.port = port;
        let native = Native::new(c).unwrap();
        let shutdown = tokio_util::sync::CancellationToken::new();
        let task = tokio::spawn(native.clone().supervise(shutdown.clone()));
        // 等健康檢查通過（最多 10 秒）
        for _ in 0..100 {
            if native.healthy() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(native.healthy(), "native 程式應該通過健康檢查");
        let req = Request::builder()
            .uri("/hello")
            .header("host", "py.localhost")
            .body(Body::empty())
            .unwrap();
        let resp = native.proxy(req, "127.0.0.1:12345".parse().unwrap()).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), 1024).await.unwrap();
        assert_eq!(&bytes[..], b"native-ok");
        shutdown.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    }
}
