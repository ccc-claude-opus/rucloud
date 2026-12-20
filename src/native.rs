//! 原生 sidecar（`[[native]]`，rucloud 擴充，Cloudflare 沒有）：站長自己部署的原生程式
//! （rubook、leanbook、rusearch 原生版…）由 rucloud 啟動、監督、健康檢查、掛了重啟，
//! 並以子網域（`<名稱>.<base>` 或 hosts）反向代理進去。
//!
//! 安全邊界：只有 rucloud.toml 裡寫死的指令會被執行（argv 陣列，不經 shell），
//! [install] / [dynamic] 的不可信應用不能宣告 native。程式聽 127.0.0.1:<port>，
//! 對外只經 rucloud 閘道（TLS、Host 分派都和 Worker 應用一樣）。
//! WebSocket upgrade 用原始 TCP 轉接（ws::tunnel_stream），rucloud 不解讀訊框。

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
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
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
    /// 進 bubblewrap 籠子（Linux）：只看得到系統唯讀目錄與 cwd（可寫），
    /// 網路共用（要聽 127.0.0.1:<port>）。半可信程式用；macOS 不支援。
    #[serde(default)]
    pub isolate: bool,
    /// 記憶體上限 MB（Linux cgroup v2，best-effort：寫不進去只警告）
    pub memory_mb: Option<u32>,
    /// CPU 上限（顆數，Linux cgroup v2 cpu.max，best-effort）
    pub cpu: Option<f64>,
    /// 連續健康檢查失敗幾次就殺掉重啟（預設 3 次＝約 15 秒；0 = 不因健康失敗重啟）。
    /// 啟動後 60 秒寬限（或曾經健康過）才開始計，避免慢啟動被誤殺。
    #[serde(default = "health_failures")]
    pub health_failures: u32,
}

fn health_failures() -> u32 {
    3
}

fn health_path() -> String {
    "/".into()
}
fn yes() -> bool {
    true
}

pub struct Native {
    pub cfg: NativeCfg,
    /// 子程序 stdout/stderr（管理 API /apps/<name>/logs 與 tail 用）
    pub logs: Arc<crate::observe::Logs>,
    healthy: AtomicBool,
    /// 連續健康檢查失敗次數；曾經健康過（寬限判斷）
    failures: AtomicU32,
    ever_healthy: AtomicBool,
    restarts: AtomicU64,
    pid: AtomicU32,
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
        if cfg.isolate && !cfg!(target_os = "linux") {
            bail!("[[native]] {} 的 isolate 只支援 Linux（bubblewrap）", cfg.name);
        }
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .tcp_nodelay(true)
            .build()?;
        let logs = Arc::new(crate::observe::Logs::new(&cfg.name, None, 0));
        Ok(Arc::new(Native {
            cfg,
            logs,
            healthy: AtomicBool::new(false),
            failures: AtomicU32::new(0),
            ever_healthy: AtomicBool::new(false),
            restarts: AtomicU64::new(0),
            pid: AtomicU32::new(0),
            http,
        }))
    }

    pub fn name(&self) -> &str {
        &self.cfg.name
    }

    pub fn healthy(&self) -> bool {
        self.healthy.load(Ordering::Relaxed)
    }

    pub fn restarts(&self) -> u64 {
        self.restarts.load(Ordering::Relaxed)
    }

    pub fn pid(&self) -> Option<u32> {
        match self.pid.load(Ordering::Relaxed) {
            0 => None,
            p => Some(p),
        }
    }

    /// 管理 API（/apps、/health、/stats）用的狀態
    pub fn status(&self) -> serde_json::Value {
        serde_json::json!({
            "name": self.cfg.name,
            "kind": "native",
            "hosts": self.cfg.hosts,
            "port": self.cfg.port,
            "command": self.cfg.command,
            "isolate": self.cfg.isolate,
            "memory_mb": self.cfg.memory_mb,
            "cpu": self.cfg.cpu,
            "healthy": self.healthy(),
            "pid": self.pid(),
            "restarts": self.restarts(),
        })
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
                            if ok {
                                me.failures.store(0, Ordering::Relaxed);
                                me.ever_healthy.store(true, Ordering::Relaxed);
                            } else {
                                me.failures.fetch_add(1, Ordering::Relaxed);
                            }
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
                    self.pid.store(child.id().unwrap_or(0), Ordering::Relaxed);
                    self.apply_cgroup(child.id());
                    self.capture(child.stdout.take(), "console");
                    self.capture(child.stderr.take(), "error");
                    tracing::info!(
                        "[native:{}] 已啟動（pid {:?}，127.0.0.1:{}）",
                        self.cfg.name,
                        child.id(),
                        self.cfg.port
                    );
                    let started = tokio::time::Instant::now();
                    self.failures.store(0, Ordering::Relaxed);
                    self.ever_healthy.store(false, Ordering::Relaxed);
                    let mut watchdog = tokio::time::interval(Duration::from_secs(5));
                    tokio::select! {
                        _ = async {
                            loop {
                                watchdog.tick().await;
                                let limit = self.cfg.health_failures;
                                if limit == 0 {
                                    continue;
                                }
                                let grace_over = self.ever_healthy.load(Ordering::Relaxed)
                                    || started.elapsed() > Duration::from_secs(60);
                                if grace_over && self.failures.load(Ordering::Relaxed) >= limit {
                                    break;
                                }
                            }
                        } => {
                            tracing::warn!(
                                "[native:{}] 健康檢查連續失敗 {} 次，殺掉重啟",
                                self.cfg.name,
                                self.failures.load(Ordering::Relaxed)
                            );
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            self.pid.store(0, Ordering::Relaxed);
                            self.healthy.store(false, Ordering::Relaxed);
                        }
                        status = child.wait() => {
                            self.pid.store(0, Ordering::Relaxed);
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
        let mut cmd = if self.cfg.isolate {
            self.isolated_command()?
        } else {
            let mut c = tokio::process::Command::new(&self.cfg.command[0]);
            c.args(&self.cfg.command[1..]);
            c
        };
        cmd.env("PORT", self.cfg.port.to_string())
            .envs(&self.cfg.env)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        if let Some(cwd) = &self.cfg.cwd {
            cmd.current_dir(cwd);
        }
        cmd.spawn().with_context(|| format!("無法啟動 {}", self.cfg.command.join(" ")))
    }

    fn isolated_command(&self) -> Result<tokio::process::Command> {
        let bwrap = std::env::var_os("PATH")
            .and_then(|p| std::env::split_paths(&p).map(|d| d.join("bwrap")).find(|p| p.is_file()))
            .context("isolate 需要 bubblewrap（bwrap；Debian：apt install bubblewrap）")?;
        let mut cmd = tokio::process::Command::new(bwrap);
        cmd.args(self.bwrap_args());
        Ok(cmd)
    }

    /// bwrap 參數：系統唯讀、cwd 可寫、/tmp tmpfs、網路共用（聽本機埠）、其餘 namespace 隔離
    fn bwrap_args(&self) -> Vec<String> {
        let mut a: Vec<String> = [
            "--die-with-parent",
            "--new-session",
            "--unshare-all",
            "--share-net",
            "--unshare-user",
            "--disable-userns",
            "--cap-drop",
            "ALL",
            "--hostname",
            "native",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        for d in [
            "/usr",
            "/bin",
            "/sbin",
            "/lib",
            "/lib64",
            "/lib32",
            "/etc/ssl",
            "/etc/ca-certificates",
            "/etc/resolv.conf",
        ] {
            let p = std::path::Path::new(d);
            match std::fs::read_link(p) {
                Ok(target) => a.extend(["--symlink".into(), target.to_string_lossy().into_owned(), d.into()]),
                Err(_) if p.exists() => a.extend(["--ro-bind".into(), d.into(), d.into()]),
                Err(_) => {}
            }
        }
        // 籠子內 uid/gid 對齊外面，cwd（bind 可寫）才寫得進去
        #[cfg(target_os = "linux")]
        a.extend([
            "--uid".into(),
            unsafe { libc::getuid() }.to_string(),
            "--gid".into(),
            unsafe { libc::getgid() }.to_string(),
        ]);
        a.extend(["--proc".into(), "/proc".into(), "--dev".into(), "/dev".into()]);
        a.extend(["--tmpfs".into(), "/tmp".into()]);
        if let Some(cwd) = &self.cfg.cwd {
            let c = cwd.to_string_lossy().into_owned();
            a.extend(["--bind".into(), c.clone(), c.clone(), "--chdir".into(), c]);
        }
        a.push("--".into());
        a.extend(self.cfg.command.iter().cloned());
        a
    }

    /// memory_mb / cpu 上限：cgroup v2 子群組，best-effort（權限不足只警告，不擋啟動）
    fn apply_cgroup(&self, pid: Option<u32>) {
        if self.cfg.memory_mb.is_none() && self.cfg.cpu.is_none() {
            return;
        }
        let Some(_pid) = pid else { return };
        #[cfg(target_os = "linux")]
        {
            let pid = _pid;
            let dir = std::path::PathBuf::from(format!("/sys/fs/cgroup/rucloud-native-{}", self.cfg.name));
            let r = (|| -> std::io::Result<()> {
                std::fs::create_dir_all(&dir)?;
                if let Some(mb) = self.cfg.memory_mb {
                    std::fs::write(dir.join("memory.max"), format!("{}", mb as u64 * 1024 * 1024))?;
                }
                if let Some(cpu) = self.cfg.cpu {
                    std::fs::write(dir.join("cpu.max"), format!("{} 100000", (cpu * 100_000.0) as u64))?;
                }
                std::fs::write(dir.join("cgroup.procs"), pid.to_string())
            })();
            if let Err(e) = r {
                tracing::warn!("[native:{}] cgroup 上限設定失敗（{e}），程式照常執行但沒有限制", self.cfg.name);
            }
        }
        #[cfg(not(target_os = "linux"))]
        tracing::warn!("[native:{}] memory_mb/cpu 只支援 Linux cgroup，忽略", self.cfg.name);
    }

    /// 子程序輸出逐行收進 logs（同時 echo 到 rucloud 的 stdout/stderr）
    fn capture<R: tokio::io::AsyncRead + Unpin + Send + 'static>(self: &Arc<Self>, out: Option<R>, kind: &'static str) {
        let Some(out) = out else { return };
        let me = self.clone();
        tokio::spawn(async move {
            use tokio::io::AsyncBufReadExt;
            let mut lines = tokio::io::BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                me.logs.push(kind, &line, true);
            }
        });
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

    /// 反向代理到 127.0.0.1:<port>（串流進、串流出；WebSocket upgrade 原始 TCP 轉接）
    pub async fn proxy(&self, req: Request, peer: SocketAddr) -> Response<Body> {
        if crate::ws::is_upgrade(req.headers()) {
            return self.proxy_ws(req, peer).await;
        }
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

    /// WebSocket upgrade：原始 TCP 連到 native 程式，101 之後位元組直接對接
    async fn proxy_ws(&self, req: Request, peer: SocketAddr) -> Response<Body> {
        let pq = req
            .uri()
            .path_and_query()
            .map(|p| p.as_str().to_string())
            .unwrap_or_else(|| "/".into());
        let mut headers = axum::http::HeaderMap::new();
        for (k, v) in req.headers().iter() {
            if k == header::HOST || HOP_BY_HOP.contains(&k.as_str()) || k.as_str().starts_with("x-rucloud-") {
                continue;
            }
            headers.append(k.clone(), v.clone());
        }
        let proto = if req.extensions().get::<crate::gateway::ViaTls>().is_some() {
            "https"
        } else {
            "http"
        };
        if let Ok(v) = peer.ip().to_string().parse() {
            headers.insert("x-forwarded-for", v);
        }
        if let Ok(v) = proto.parse() {
            headers.insert("x-forwarded-proto", v);
        }
        if let Some(h) = req.headers().get(header::HOST) {
            headers.insert("x-forwarded-host", h.clone());
        }
        let host = format!("127.0.0.1:{}", self.cfg.port);
        match tokio::net::TcpStream::connect(&host).await {
            Ok(stream) => match crate::ws::tunnel_stream(req, stream, &pq, &headers, &host, None).await {
                Ok(resp) => resp,
                Err(e) => (
                    StatusCode::BAD_GATEWAY,
                    format!("rucloud：native 應用 {} WebSocket 轉接失敗：{e}\n", self.cfg.name),
                )
                    .into_response(),
            },
            Err(e) => (
                StatusCode::BAD_GATEWAY,
                format!("rucloud：native 應用 {} 連不上（{host}）：{e}\n", self.cfg.name),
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
            isolate: false,
            memory_mb: None,
            cpu: None,
            health_failures: 3,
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

    #[cfg(target_os = "linux")]
    #[test]
    fn bwrap_args_isolate() {
        let mut c = cfg();
        c.isolate = true;
        c.cwd = Some(PathBuf::from("/srv/notebooks"));
        let n = Native::new(c).unwrap();
        let a = n.bwrap_args();
        assert!(a.contains(&"--share-net".to_string()));
        assert!(a.contains(&"--disable-userns".to_string()));
        let pos = a.iter().position(|x| x == "--bind").unwrap();
        assert_eq!(a[pos + 1], "/srv/notebooks");
        assert_eq!(a.last().unwrap(), "8766");
        // 家目錄不可見：沒有任何 bind 指向 /home
        assert!(!a.iter().any(|x| x.starts_with("/home")));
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

    #[tokio::test]
    async fn proxies_websocket() {
        // python3 原始 socket：回 101 後把收到的 frame payload 原樣 echo（不解讀內容）
        let port = 18767;
        let mut c = cfg();
        c.name = "ws".into();
        c.command = vec![
            "python3".into(),
            "-c".into(),
            format!(
                "import socket,time\ns=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind(('127.0.0.1',{port}));s.listen(5)\nwhile True:\n c,_=s.accept()\n data=b''\n while b'\\r\\n\\r\\n' not in data: data+=c.recv(4096)\n if b'upgrade' not in data.lower():\n  c.sendall(b'HTTP/1.1 200 OK\\r\\ncontent-length: 2\\r\\n\\r\\nok');c.close();continue\n c.sendall(b'HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n')\n frame=c.recv(4096)\n c.sendall(frame)\n time.sleep(2)"
            ),
        ];
        c.port = port;
        let native = Native::new(c).unwrap();
        let shutdown = tokio_util::sync::CancellationToken::new();
        let task = tokio::spawn(native.clone().supervise(shutdown.clone()));
        for _ in 0..100 {
            if native.healthy() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        // axum server 把請求交給 native.proxy
        let app = axum::Router::new().fallback(move |req: Request| {
            let n = native.clone();
            async move { n.proxy(req, "127.0.0.1:12345".parse().unwrap()).await }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        // 原始 TCP 做 WebSocket handshake
        let mut client = tokio::net::TcpStream::connect(addr).await.unwrap();
        client
            .write_all(b"GET /ws HTTP/1.1\r\nhost: ws.localhost\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n")
            .await
            .unwrap();
        let mut buf = vec![0u8; 4096];
        let n = tokio::time::timeout(Duration::from_secs(5), client.read(&mut buf))
            .await
            .unwrap()
            .unwrap();
        let head = String::from_utf8_lossy(&buf[..n]).into_owned();
        assert!(head.contains("101"), "應該升級成功：{head}");
        // 送一個 masked text frame "hi"，echo 回來應該一模一樣
        let frame = [0x81, 0x82, 0x01, 0x02, 0x03, 0x04, b'h' ^ 0x01, b'i' ^ 0x02];
        client.write_all(&frame).await.unwrap();
        let n = tokio::time::timeout(Duration::from_secs(5), client.read(&mut buf))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&buf[..n], &frame, "frame 應該原樣 echo");
        server.abort();
        shutdown.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    }
}
