//! 設定檔：讀 wrangler.jsonc / wrangler.json（Cloudflare 的格式）、.dev.vars，
//! 以及 rucloud 自己的多應用設定 rucloud.toml。

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// wrangler.jsonc 裡 rucloud 看得懂的欄位；其他欄位忽略。
#[derive(Debug, Deserialize, Default, Clone)]
#[serde(default)]
pub struct Wrangler {
    pub name: Option<String>,
    pub main: Option<String>,
    pub compatibility_date: Option<String>,
    pub vars: serde_json::Map<String, Value>,
    pub d1_databases: Vec<D1Cfg>,
    pub kv_namespaces: Vec<KvCfg>,
    pub r2_buckets: Vec<R2Cfg>,
    pub assets: Option<AssetsCfg>,
    pub queues: QueuesCfg,
    pub triggers: TriggersCfg,
    pub durable_objects: DurableObjectsCfg,
    pub vectorize: Vec<VectorizeCfg>,
    pub ai: Option<AiCfg>,
    pub images: Option<ImagesCfg>,
    pub send_email: Vec<crate::email::SendEmailCfg>,
    pub ratelimits: Vec<RateLimitCfg>,
    pub services: Vec<ServiceCfg>,
    pub migrations: Vec<MigrationCfg>,
    pub rules: Vec<RuleCfg>,
    pub workflows: Vec<WorkflowCfg>,
    pub hyperdrive: Vec<HyperdriveCfg>,
    pub analytics_engine_datasets: Vec<AnalyticsCfg>,
    /// Cloudflare 的 routes / route：rucloud 取出其中的主機名稱當作這個應用的網域
    pub routes: Vec<RouteCfg>,
    pub route: Option<RouteCfg>,
}

/// "shop.example.com/*" 或 { pattern: "shop.example.com", custom_domain: true }
#[derive(Debug, Deserialize, Clone)]
#[serde(untagged)]
pub enum RouteCfg {
    Pattern(String),
    Object { pattern: String },
}

impl Wrangler {
    /// routes 裡的主機名稱（有萬用字元的略過）
    pub fn route_hosts(&self) -> Vec<String> {
        self.routes
            .iter()
            .chain(self.route.iter())
            .filter_map(|r| {
                let p = match r {
                    RouteCfg::Pattern(p) | RouteCfg::Object { pattern: p } => p,
                };
                let p = p.split_once("://").map(|(_, r)| r).unwrap_or(p);
                let host = p.split('/').next().unwrap_or("").to_ascii_lowercase();
                (!host.is_empty() && !host.contains('*')).then_some(host)
            })
            .collect()
    }
}

/// Hyperdrive：rucloud 不做連線池，直接把資料庫的連線字串交給 Worker
#[derive(Debug, Deserialize, Clone)]
pub struct HyperdriveCfg {
    pub binding: String,
    /// 和 wrangler dev 相同的欄位；也可以用環境變數
    /// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> 或 .dev.vars 裡的同名變數
    #[serde(rename = "localConnectionString")]
    pub local_connection_string: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct AnalyticsCfg {
    pub binding: String,
    pub dataset: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct WorkflowCfg {
    pub name: String,
    pub binding: String,
    pub class_name: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct D1Cfg {
    pub binding: String,
    pub database_name: Option<String>,
    pub migrations_dir: Option<String>,
}

impl D1Cfg {
    pub fn db_name(&self) -> &str {
        self.database_name.as_deref().unwrap_or(&self.binding)
    }
}

#[derive(Debug, Deserialize, Clone)]
pub struct KvCfg {
    pub binding: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct R2Cfg {
    pub binding: String,
    pub bucket_name: Option<String>,
    /// rucloud 擴充：物件變動時送訊息到佇列（Cloudflare 是用 wrangler r2 bucket notification 設定）
    #[serde(default)]
    pub event_notifications: Vec<R2NotificationCfg>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct R2NotificationCfg {
    pub queue: String,
    /// PutObject、CopyObject、CompleteMultipartUpload、DeleteObject；不給就全部
    #[serde(default)]
    pub actions: Vec<String>,
    pub prefix: Option<String>,
    pub suffix: Option<String>,
}

#[derive(Debug, Deserialize, Clone, Default)]
#[serde(default)]
pub struct AssetsCfg {
    pub directory: Option<String>,
    pub binding: Option<String>,
    /// true / false / ["/api/*", "!/api/docs/*"]
    pub run_worker_first: Value,
    /// "single-page-application" | "404-page" | "none"
    pub not_found_handling: Option<String>,
}

#[derive(Debug, Deserialize, Clone, Default)]
#[serde(default)]
pub struct QueuesCfg {
    pub producers: Vec<QueueProducerCfg>,
    pub consumers: Vec<QueueConsumerCfg>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct QueueProducerCfg {
    pub binding: String,
    pub queue: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct QueueConsumerCfg {
    pub queue: String,
    /// "http_pull"：不推給 Worker，由外部用管理埠的 pull API 取
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub max_batch_size: Option<usize>,
    pub max_batch_timeout: Option<f64>,
    pub max_retries: Option<u32>,
    pub dead_letter_queue: Option<String>,
    pub retry_delay: Option<u64>,
}

#[derive(Debug, Deserialize, Clone, Default)]
#[serde(default)]
pub struct TriggersCfg {
    pub crons: Vec<String>,
}

#[derive(Debug, Deserialize, Clone, Default)]
#[serde(default)]
pub struct DurableObjectsCfg {
    pub bindings: Vec<DurableObjectBindingCfg>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct DurableObjectBindingCfg {
    pub name: String,
    pub class_name: String,
}

/// 模組規則：import 非 JS 檔時怎麼處理（Text、Data、CompiledWasm）
#[derive(Debug, Deserialize, Clone, serde::Serialize)]
pub struct RuleCfg {
    #[serde(rename = "type")]
    pub kind: String,
    pub globs: Vec<String>,
}

#[derive(Debug, Deserialize, Clone, Default)]
#[serde(default)]
pub struct MigrationCfg {
    pub tag: Option<String>,
    pub new_classes: Vec<String>,
    pub new_sqlite_classes: Vec<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct VectorizeCfg {
    pub binding: String,
    pub index_name: String,
    /// rucloud 擴充：cosine（預設）、euclidean、dot-product
    pub metric: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct AiCfg {
    pub binding: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct ImagesCfg {
    pub binding: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct RateLimitCfg {
    pub name: String,
    pub simple: RateLimitSimple,
}

#[derive(Debug, Deserialize, Clone)]
pub struct RateLimitSimple {
    pub limit: u64,
    pub period: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ServiceCfg {
    pub binding: String,
    pub service: String,
    /// 具名 entrypoint（目標應用 export 的 WorkerEntrypoint 類別）；不給就是 default
    pub entrypoint: Option<String>,
    /// 給目標應用的資料（和 Cloudflare 一樣，目標在 ctx.props 讀到）；由設定決定，呼叫端改不了
    #[serde(default)]
    pub props: Option<Value>,
}

/// 這些設定不會從最上層繼承到 env.<名稱>（和 wrangler 一樣），環境裡沒寫就是沒有
const NON_INHERITABLE: &[&str] = &[
    "vars",
    "d1_databases",
    "kv_namespaces",
    "r2_buckets",
    "durable_objects",
    "queues",
    "services",
    "vectorize",
    "ai",
    "images",
    "send_email",
    "ratelimits",
];

/// 找應用資料夾裡的 wrangler 設定檔並解析（wrangler.jsonc / wrangler.json / wrangler.toml）。
/// env 有給時套用 `env.<名稱>` 的設定，應用名稱變成 `<name>-<env>`。
pub fn load_wrangler(dir: &Path, env: Option<&str>) -> Result<Wrangler> {
    let raw = load_wrangler_value(dir, env)?;
    serde_json::from_value(raw).with_context(|| format!("{} 的 wrangler 設定有欄位格式不對", dir.display()))
}

/// rucloud 讀得到但不支援（會被忽略）的 wrangler 欄位，和原因
pub const UNSUPPORTED: &[(&str, &str)] = &[
    ("compatibility_flags", "會被忽略；Node.js 相容（nodejs_compat）一律開著"),
    (
        "tail_consumers",
        "不支援 Tail Workers；請用 rucloud tail 或管理埠的 /apps/<應用>/tail",
    ),
    ("unsafe", "不支援 unsafe 綁定"),
    ("containers", "不支援 Containers"),
    ("browser", "不支援 Browser Rendering"),
    ("dispatch_namespaces", "不支援 Workers for Platforms"),
    ("mtls_certificates", "不支援 mTLS 憑證綁定"),
    ("secrets_store_secrets", "不支援 Secrets Store；請用 .dev.vars 或 env_file"),
    ("pipelines", "不支援 Pipelines"),
    ("vpc_services", "不支援 VPC services"),
    ("placement", "單機，Smart Placement 沒有意義"),
    ("limits", "會被忽略；請用 rucloud.toml 的 max_block_ms、memory_mb"),
];

/// 設定裡用到、但 rucloud 不支援的欄位
pub fn unsupported_keys(dir: &Path, env: Option<&str>) -> Vec<(&'static str, &'static str)> {
    let Ok(raw) = load_wrangler_value(dir, env) else { return vec![] };
    UNSUPPORTED
        .iter()
        .filter(|(k, _)| raw.get(*k).is_some_and(|v| !v.is_null()))
        .copied()
        .collect()
}

/// 讀 wrangler 設定成 JSON，並套用環境（還沒轉成 Wrangler）
pub fn load_wrangler_value(dir: &Path, env: Option<&str>) -> Result<Value> {
    let mut raw: Value = 'found: {
        for name in ["wrangler.jsonc", "wrangler.json"] {
            let p = dir.join(name);
            if p.exists() {
                let text = std::fs::read_to_string(&p).with_context(|| format!("讀不到 {}", p.display()))?;
                break 'found json5::from_str(&text).with_context(|| format!("{} 格式不對", p.display()))?;
            }
        }
        let p = dir.join("wrangler.toml");
        if p.exists() {
            let text = std::fs::read_to_string(&p).with_context(|| format!("讀不到 {}", p.display()))?;
            break 'found toml::from_str(&text).with_context(|| format!("{} 格式不對", p.display()))?;
        }
        bail!("{} 裡找不到 wrangler.jsonc / wrangler.json / wrangler.toml", dir.display())
    };
    let envs = raw.as_object_mut().and_then(|o| o.remove("env"));
    if let Some(env) = env {
        let over = envs
            .as_ref()
            .and_then(|e| e.get(env))
            .and_then(|e| e.as_object())
            .with_context(|| format!("{}：wrangler 設定裡沒有 env.{env}", dir.display()))?;
        let top = raw.as_object_mut().context("wrangler 設定的最上層要是物件")?;
        for k in NON_INHERITABLE {
            top.remove(*k);
        }
        let base_name = top.get("name").and_then(|n| n.as_str()).map(String::from);
        for (k, v) in over {
            top.insert(k.clone(), v.clone());
        }
        if !over.contains_key("name")
            && let Some(n) = base_name
        {
            top.insert("name".into(), Value::String(format!("{n}-{env}")));
        }
    }
    Ok(raw)
}

/// 讀 .dev.vars（有 env 時優先讀 .dev.vars.<env>；都沒有就讀 .env）：KEY=VALUE，# 開頭是註解，值可以用引號包起來。
pub fn load_dev_vars(dir: &Path, env: Option<&str>) -> BTreeMap<String, String> {
    let mut names = Vec::new();
    if let Some(e) = env {
        names.push(format!(".dev.vars.{e}"));
    }
    names.extend([".dev.vars".to_string()]);
    if let Some(e) = env {
        names.push(format!(".env.{e}"));
    }
    names.push(".env".to_string());
    for name in names {
        if let Ok(text) = std::fs::read_to_string(dir.join(name)) {
            return parse_env(&text);
        }
    }
    BTreeMap::new()
}

pub fn parse_env(text: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((k, v)) = line.split_once('=') else { continue };
        let v = v.trim();
        let v = if v.len() >= 2 && ((v.starts_with('"') && v.ends_with('"')) || (v.starts_with('\'') && v.ends_with('\''))) {
            v[1..v.len() - 1].replace("\\n", "\n")
        } else {
            v.to_string()
        };
        out.insert(k.trim().to_string(), v);
    }
    out
}

/// rucloud.toml：一個程序同時跑多個應用。
#[derive(Debug, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct ServeConfig {
    #[serde(default = "default_state")]
    pub state_dir: PathBuf,
    #[serde(default = "default_node")]
    pub node: String,
    #[serde(default = "default_bind")]
    pub bind: String,
    /// 依 Host 標頭分派到各應用的共用入口
    pub edge: Option<EdgeCfg>,
    pub ai_gateway: Option<crate::ai_gateway::GatewayCfg>,
    /// R2 的 S3 相容 API
    pub s3: Option<crate::s3::S3Cfg>,
    /// 管理埠：/health、/metrics、log
    pub admin: Option<AdminCfg>,
    /// HTTPS（自備憑證或 ACME）
    pub tls: Option<crate::tls::TlsCfg>,
    /// 持續複寫到 S3 相容儲存或另一個資料夾
    pub replicate: Option<crate::replicate::ReplicateCfg>,
    /// 允許透過管理 API 在執行中新增應用（每個應用自己的 Worker 程序與資料）
    pub dynamic: Option<DynamicCfg>,
    /// 安裝的應用：由安裝程式（grant 的應用）新增，用自己的名稱，權限以 service binding 給
    pub install: Option<InstallCfg>,
    /// 寄信（send_email 綁定）用的 SMTP；管理 API 的 /email 改過後以 <state_dir>/email.json 為準
    pub email: Option<crate::email::EmailCfg>,
    /// Workers AI 的後端（OpenAI 相容）與每個應用每天的上限；管理 API 的 /ai 改過後以 <state_dir>/ai.json 為準
    pub ai: Option<crate::ai::AiBackend>,
    /// 作業系統層級的隔離（Linux 的 bubblewrap）：不可信的應用的 Worker 放進籠子
    pub isolation: Option<crate::sandbox::IsolationCfg>,
    /// 自己的網域：每個應用自動有 <名稱>.<base>
    pub domain: Option<DomainCfg>,
    /// 信任的反向代理（IP、CIDR，或 "cloudflare"）：只有從這些位址來的請求才採用
    /// X-Forwarded-For / X-Forwarded-Proto / CF-Connecting-IP。預設只信任本機
    #[serde(default = "crate::proxy::default_list")]
    pub trusted_proxies: Vec<String>,
    /// 回應壓縮（gzip、brotli）
    #[serde(default = "yes")]
    pub compression: bool,
    /// 收到 SIGTERM 後最多等幾秒讓進行中的請求做完
    #[serde(default = "thirty")]
    pub shutdown_timeout: u64,
    /// scale to zero：Worker 程序閒置幾秒就停掉，有請求/Cron/佇列/鬧鐘再啟動（冷啟動）。
    /// 不設 = 不停（預設）；[[app]] 的 idle_timeout_secs 可以覆蓋，0 = 該應用不停
    pub idle_timeout_secs: Option<u64>,
    #[serde(default, rename = "app")]
    pub apps: Vec<AppEntry>,
    /// 原生 sidecar：站長自己的原生程式（rubook 等），rucloud 啟動、監督、反向代理
    #[serde(default, rename = "native")]
    pub natives: Vec<crate::native::NativeCfg>,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct AdminCfg {
    #[serde(default = "admin_port")]
    pub port: u16,
    /// 預設只聽 127.0.0.1
    #[serde(default = "localhost")]
    pub bind: String,
    /// 有設定時 /apps/* 需要帶 token（Authorization: Bearer 或 ?token=）
    pub token: Option<String>,
    /// 管理 API 也透過 HTTPS 用這個網域對外（例如 admin.example.com，需要 [tls]）；會自動申請憑證
    pub host: Option<String>,
}

fn admin_port() -> u16 {
    8799
}
fn localhost() -> String {
    "127.0.0.1".into()
}
fn thirty() -> u64 {
    30
}

#[derive(Debug, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct EdgeCfg {
    pub port: u16,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct AppEntry {
    pub path: PathBuf,
    pub name: Option<String>,
    pub port: Option<u16>,
    #[serde(default)]
    pub hosts: Vec<String>,
    #[serde(default = "one")]
    pub instances: usize,
    /// 額外的密鑰檔（KEY=VALUE），會覆蓋 .dev.vars
    pub env_file: Option<PathBuf>,
    /// wrangler 設定的環境（env.<名稱>）
    pub env: Option<String>,
    /// 啟動時套用 D1 的 migrations（migrations/ 資料夾）
    #[serde(default)]
    pub d1_migrate: bool,
    /// 啟動時對 D1 執行的 SQL 檔：{ DB = "schema.sql" }
    #[serde(default)]
    pub d1_init: BTreeMap<String, PathBuf>,
    #[serde(default)]
    pub watch: bool,
    /// Node 權限模型：只能讀應用資料夾、不能開子程序（預設開啟）
    #[serde(default = "yes")]
    pub sandbox: bool,
    /// 沙箱額外允許讀取的路徑（例如 monorepo 上層的 node_modules）
    #[serde(default)]
    pub allow_read: Vec<PathBuf>,
    /// 沙箱額外允許寫入的路徑
    #[serde(default)]
    pub allow_write: Vec<PathBuf>,
    /// 每個 Worker 程序的 JS heap 上限（MB）
    pub memory_mb: Option<u32>,
    /// 事件迴圈卡住超過幾毫秒就重開程序；0 = 不檢查。預設 30000
    pub max_block_ms: Option<u64>,
    /// 閘道快取 Worker 回應的容量（MB），依 Cache-Control；不設 = 不快取
    pub cache_mb: Option<usize>,
    /// Durable Object 閒置多久（毫秒）就從記憶體移除；0 = 不移除。預設 60000
    pub do_idle_ms: Option<u64>,
    /// scale to zero：閒置幾秒停掉 Worker 程序（覆蓋全域 idle_timeout_secs；0 = 不停）
    pub idle_timeout_secs: Option<u64>,
    /// Worker 的 log 每天寫一個檔（<state>/<應用>/logs/）
    #[serde(default = "yes")]
    pub log_files: bool,
    /// 這個應用的 log 檔合計最多幾 MB，超過就刪最舊的（預設 64）
    pub log_max_mb: Option<u64>,
    /// 安裝的應用（[install]）：權限讀自 <state>/<應用>/grants.json
    #[serde(skip)]
    pub installed: bool,
    /// 不可信的程式碼（[install]、[dynamic]）：有 [isolation] 時放進作業系統層級的籠子
    #[serde(skip)]
    pub untrusted: bool,
    /// 這個應用也放進籠子（[isolation]；不可信的應用一律放）。籠子裡只能連網際網路，連不到本機與區網
    #[serde(default)]
    pub isolate: bool,
    /// 籠子裡的應用還可以連的本機服務（"host:port"，例如 "127.0.0.1:8799"）；其他本機與區網的位址都連不到
    #[serde(default)]
    pub allow_connect: Vec<String>,
}

fn default_state() -> PathBuf {
    PathBuf::from(".rucloud")
}
/// `[domain]`：每個應用自動對應 <應用名稱>.<base>（DNS 請把 base 與 *.base 指到這台機器）
#[derive(Debug, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct DomainCfg {
    pub base: String,
    /// base 本身（example.com）給哪個應用
    pub root: Option<String>,
}

/// `[dynamic]`：執行中新增的應用。用在「替使用者執行程式碼」的服務（例如 apps/app-builder），
/// 每個應用是自己的 Worker 程序、自己的沙箱與資料，只能用不會碰到其他應用的綁定。
#[derive(Debug, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct DynamicCfg {
    /// 應用名稱必須以它開頭，避免蓋掉設定檔裡的應用
    #[serde(default = "dyn_prefix")]
    pub prefix: String,
    /// 只能新增、更新、刪除這些應用的 token（給產生應用的服務用，不必給它完整的管理 token）。
    /// 不設就每次啟動隨機產生（透過 grant 交給需要的應用）
    pub token: Option<String>,
    /// 哪些應用（rucloud.toml 裡的名稱）可以管理執行中新增的應用：
    /// rucloud 會把 RUCLOUD_ADMIN_URL 與 RUCLOUD_DYNAMIC_TOKEN 放進它們的 env
    #[serde(default)]
    pub grant: Vec<String>,
    /// 最多幾個應用
    #[serde(default = "dyn_max")]
    pub max_apps: usize,
    /// 每個應用幾個 Worker 程序
    #[serde(default = "one")]
    pub instances: usize,
    /// 每個 Worker 程序的 JS heap 上限（MB）
    #[serde(default = "dyn_memory")]
    pub memory_mb: u32,
    /// 事件迴圈卡住多久（毫秒）就重開程序
    #[serde(default = "dyn_block")]
    pub max_block_ms: u64,
    /// scale to zero：閒置幾秒停掉 Worker 程序（不設用全域 idle_timeout_secs）
    pub idle_timeout_secs: Option<u64>,
}

/// `[install]`：安裝的應用。像手機的 App：程式碼由安裝程式（grant 的應用）取得、檢查後交給 rucloud，
/// 用自己的名稱（<名稱>.<網域>），只能用不會碰到其他應用的綁定；使用者同意的權限以 service binding
/// （連到 services 列出的系統應用，props 說明是哪個應用、什麼權限）與對外連線開關給它
#[derive(Debug, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct InstallCfg {
    /// 只能管理安裝的應用的 token；不設就每次啟動隨機產生（透過 grant 交給安裝程式）
    pub token: Option<String>,
    /// 哪些應用（rucloud.toml 裡的名稱）是安裝程式：env 會有 RUCLOUD_ADMIN_URL 與 RUCLOUD_INSTALL_TOKEN
    #[serde(default)]
    pub grant: Vec<String>,
    /// 安裝的應用可以被綁定到哪些應用（rucloud.toml 裡的名稱，例如檔案、相簿）
    #[serde(default)]
    pub services: Vec<String>,
    /// 最多幾個應用
    #[serde(default = "install_max")]
    pub max_apps: usize,
    #[serde(default = "one")]
    pub instances: usize,
    #[serde(default = "install_memory")]
    pub memory_mb: u32,
    #[serde(default = "install_block")]
    pub max_block_ms: u64,
    /// scale to zero：閒置幾秒停掉 Worker 程序（不設用全域 idle_timeout_secs）
    pub idle_timeout_secs: Option<u64>,
}

/// 安裝的應用的權限（<state>/<應用>/grants.json）
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct Grants {
    /// 加進應用的 service binding（目標必須在 [install] services 裡）
    #[serde(default)]
    pub services: Vec<ServiceCfg>,
    /// Worker 可以連到外部網路（fetch、WebSocket、connect）
    #[serde(default)]
    pub network: bool,
    /// 可以用 send_email 綁定寄信（收件人仍限於寄信設定裡驗證過的地址）
    #[serde(default)]
    pub email: bool,
    /// 可以用 Workers AI（env.AI）；用的是 [ai] 設定的後端，有每天的上限
    #[serde(default)]
    pub ai: bool,
}

fn install_max() -> usize {
    200
}
fn install_memory() -> u32 {
    256
}
fn install_block() -> u64 {
    30000
}

fn dyn_prefix() -> String {
    "gen-".into()
}
fn dyn_max() -> usize {
    100
}
fn dyn_memory() -> u32 {
    128
}
fn dyn_block() -> u64 {
    5000
}

fn default_node() -> String {
    "node".into()
}
fn default_bind() -> String {
    "0.0.0.0".into()
}
fn one() -> usize {
    1
}
fn yes() -> bool {
    true
}

pub fn load_serve_config(path: &Path) -> Result<ServeConfig> {
    let text = std::fs::read_to_string(path).with_context(|| format!("讀不到 {}", path.display()))?;
    let mut cfg: ServeConfig = toml::from_str(&text).with_context(|| format!("{} 格式不對", path.display()))?;
    // 設定檔裡的相對路徑以設定檔所在的資料夾為準
    let base = path.parent().unwrap_or(Path::new("."));
    if cfg.state_dir.is_relative() {
        cfg.state_dir = base.join(&cfg.state_dir);
    }
    for app in &mut cfg.apps {
        if app.path.is_relative() {
            app.path = base.join(&app.path);
        }
        if let Some(f) = &app.env_file
            && f.is_relative()
        {
            app.env_file = Some(base.join(f));
        }
        for p in app.allow_read.iter_mut().chain(app.allow_write.iter_mut()) {
            if p.is_relative() {
                *p = base.join(&*p);
            }
        }
    }
    for n in &mut cfg.natives {
        if let Some(cwd) = &n.cwd
            && cwd.is_relative()
        {
            n.cwd = Some(base.join(cwd));
        }
    }
    Ok(cfg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_jsonc_with_comments_and_trailing_commas() {
        let w: Wrangler = json5::from_str(
            r#"{
              // 註解
              "name": "x",
              "main": "src/worker.js",
              "d1_databases": [{ "binding": "DB", "database_name": "x-db", "database_id": "0" },],
              "assets": { "directory": "./public", "run_worker_first": ["/api/*"] },
            }"#,
        )
        .unwrap();
        assert_eq!(w.name.as_deref(), Some("x"));
        assert_eq!(w.d1_databases[0].db_name(), "x-db");
        assert!(w.assets.unwrap().run_worker_first.is_array());
    }

    #[test]
    fn wrangler_toml_and_environments() {
        let dir = std::env::temp_dir().join(format!("rucloud-cfg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("wrangler.toml"),
            r#"
name = "app"
main = "src/index.ts"
[vars]
MODE = "dev"
[[d1_databases]]
binding = "DB"
database_name = "app-db"
[env.staging]
vars = { MODE = "staging" }
[[env.staging.kv_namespaces]]
binding = "KV"
id = "x"
"#,
        )
        .unwrap();
        let base = load_wrangler(&dir, None).unwrap();
        assert_eq!(base.vars["MODE"], "dev");
        assert_eq!(base.d1_databases.len(), 1);
        let st = load_wrangler(&dir, Some("staging")).unwrap();
        assert_eq!(st.name.as_deref(), Some("app-staging"));
        assert_eq!(st.main.as_deref(), Some("src/index.ts"), "main 會繼承");
        assert_eq!(st.vars["MODE"], "staging");
        assert!(st.d1_databases.is_empty(), "綁定不會繼承");
        assert_eq!(st.kv_namespaces[0].binding, "KV");
        assert!(load_wrangler(&dir, Some("nope")).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parses_native_sidecar() {
        let dir = std::env::temp_dir().join(format!("rucloud-native-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("rucloud.toml"),
            "[[native]]\nname = \"rubook\"\ncommand = [\"rubook\", \"--port\", \"8766\"]\nport = 8766\ncwd = \"notebooks\"\n",
        )
        .unwrap();
        let cfg = load_serve_config(&dir.join("rucloud.toml")).unwrap();
        assert_eq!(cfg.natives.len(), 1);
        assert_eq!(cfg.natives[0].name, "rubook");
        assert_eq!(cfg.natives[0].command, ["rubook", "--port", "8766"]);
        assert!(cfg.natives[0].restart);
        assert_eq!(cfg.natives[0].cwd.as_deref(), Some(dir.join("notebooks").as_path()));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parses_env_files() {
        let m = parse_env("# c\nA=1\nexport B=\"two words\"\nC='x'\n");
        assert_eq!(m["A"], "1");
        assert_eq!(m["B"], "two words");
        assert_eq!(m["C"], "x");
    }
}
