//! rucloud：自架的 Cloudflare Workers 平台。
//! Rust 負責邊緣閘道、靜態檔案、所有資料綁定（D1/KV/R2/Queues/DO/Vectorize）與排程；
//! Worker 的 JS 程式碼跑在 Node.js 程序裡。

mod acme;
mod admin;
mod ai;
mod ai_gateway;
mod analytics;
mod app;
mod assets;
mod bindings;
mod cache;
mod check;
mod cli;
mod config;
mod d1;
mod deploy;
mod durable;
mod egress;
mod email;
mod gateway;
mod images;
mod init;
mod kv;
mod native;
mod observe;
mod pool;
mod proxy;
mod queues;
mod r2;
mod registry;
mod replicate;
mod s3;
mod sandbox;
mod secrets;
mod server;
mod tls;
mod types;
mod vectorize;
mod workflows;
mod ws;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use config::{AppEntry, ServeConfig};
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "rucloud", version, about = "自架的 Cloudflare Workers 平台（Rust + Node.js）")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// 開發模式跑一個應用（像 wrangler dev）
    Dev {
        /// 應用資料夾（有 wrangler.jsonc 的那層）
        #[arg(default_value = ".")]
        app: PathBuf,
        #[arg(long, default_value_t = 8787)]
        port: u16,
        /// 監聽的位址（0.0.0.0 讓區網連得到）
        #[arg(long, alias = "ip", default_value = "127.0.0.1")]
        bind: String,
        /// Worker 程序數
        #[arg(long, default_value_t = 1)]
        instances: usize,
        /// 資料存放的資料夾
        #[arg(long, default_value = ".rucloud")]
        state: PathBuf,
        /// 啟動時執行 SQL 檔，例如 --d1-init DB=schema.sql（可重複）
        #[arg(long = "d1-init", value_name = "BINDING=FILE")]
        d1_init: Vec<String>,
        /// wrangler 設定的環境（env.<名稱>）
        #[arg(long)]
        env: Option<String>,
        /// 啟動時套用 D1 的 migrations（migrations/ 資料夾）
        #[arg(long)]
        d1_migrate: bool,
        /// 程式碼改了不要自動重載
        #[arg(long)]
        no_watch: bool,
        #[arg(long, default_value = "node")]
        node: String,
        /// 關掉 Node 權限模型沙箱（Worker 可以讀寫任何檔案、開子程序）
        #[arg(long)]
        no_sandbox: bool,
        /// 每個 Worker 程序的 JS heap 上限（MB）
        #[arg(long)]
        memory_mb: Option<u32>,
        /// 事件迴圈卡住超過幾毫秒就重開程序（0 = 不檢查）
        #[arg(long, default_value_t = 30_000)]
        max_block_ms: u64,
        /// 閘道快取 Worker 回應的容量（MB），依 Cache-Control
        #[arg(long)]
        cache_mb: Option<usize>,
        /// HTTPS 憑證（PEM）
        #[arg(long)]
        tls_cert: Option<PathBuf>,
        /// HTTPS 私鑰（PEM）
        #[arg(long)]
        tls_key: Option<PathBuf>,
        #[arg(long, default_value_t = 8443)]
        tls_port: u16,
        /// 開管理埠（/health、/metrics、log；只聽 127.0.0.1）
        #[arg(long)]
        admin_port: Option<u16>,
        /// 開 R2 的 S3 相容 API（金鑰取自 RUCLOUD_S3_ACCESS_KEY_ID / RUCLOUD_S3_SECRET_ACCESS_KEY）
        #[arg(long)]
        s3_port: Option<u16>,
    },
    /// 依 rucloud.toml 同時跑多個應用（正式部署用）
    Serve {
        #[arg(default_value = "rucloud.toml")]
        config: PathBuf,
    },
    /// 從範本建立新專案（rucloud init --list 看所有範本）
    Init {
        #[arg(default_value = ".")]
        dir: PathBuf,
        /// 範本：hello、typescript、d1、durable-object
        #[arg(short, long, default_value = "hello")]
        template: String,
        /// 應用名稱（預設用資料夾名稱）
        #[arg(long)]
        name: Option<String>,
        /// 資料夾不是空的也寫入
        #[arg(long)]
        force: bool,
        /// 列出所有範本
        #[arg(long)]
        list: bool,
    },
    /// 依 wrangler 設定產生 Env 的 TypeScript 型別（worker-configuration.d.ts）
    Types {
        #[arg(default_value = ".")]
        app: PathBuf,
        #[arg(long)]
        env: Option<String>,
        /// 輸出檔（預設 <應用>/worker-configuration.d.ts）
        #[arg(short, long)]
        output: Option<PathBuf>,
    },
    /// 檢查設定（rucloud.toml 或應用資料夾），不啟動任何東西；有錯誤時以 1 結束
    Check {
        #[arg(default_value = "rucloud.toml")]
        target: PathBuf,
        /// 檢查搬到 Cloudflare 會不會壞（rucloud 獨有功能、Cloudflare 不支援的 Node API、rucloud 不支援的綁定）
        #[arg(long)]
        cloudflare: bool,
    },
    /// D1 資料庫操作（execute、export、migrations）
    D1 {
        #[command(subcommand)]
        cmd: cli::D1Cmd,
    },
    /// KV 操作（put、get、list、delete）
    Kv {
        #[command(subcommand)]
        cmd: cli::KvCmd,
    },
    /// R2 物件操作
    R2 {
        #[command(subcommand)]
        cmd: cli::R2Cmd,
    },
    /// 即時看應用的 log（連到 rucloud 的管理埠）
    Tail {
        /// 應用名稱
        app: String,
        /// 管理埠的網址
        #[arg(long, default_value = "http://127.0.0.1:8799")]
        admin: String,
        /// 管理 token（也可以用環境變數 RUCLOUD_ADMIN_TOKEN）
        #[arg(long, env = "RUCLOUD_ADMIN_TOKEN")]
        token: Option<String>,
        /// 先印出最近幾筆
        #[arg(short, default_value_t = 20)]
        n: usize,
        /// 只看某一種：console、error、request
        #[arg(long)]
        kind: Option<String>,
        /// 輸出原始 JSON
        #[arg(long)]
        json: bool,
    },
    /// 部署：把應用資料夾打包上傳成新版本並啟用（不含 .dev.vars 等密鑰檔）
    Deploy {
        #[arg(default_value = ".")]
        dir: PathBuf,
        /// 應用名稱（預設用 wrangler 設定的 name）
        #[arg(long)]
        app: Option<String>,
        /// 版本說明
        #[arg(short, long, default_value = "")]
        message: String,
        /// 只上傳，不啟用
        #[arg(long)]
        no_activate: bool,
        #[command(flatten)]
        admin: cli::AdminRef,
    },
    /// 刪除部署時新增的應用（rucloud.toml 裡的應用請從設定檔移除）
    Delete {
        app: String,
        /// 連資料（D1、KV、R2、Durable Objects、版本、密鑰）一起刪
        #[arg(long)]
        purge: bool,
        #[command(flatten)]
        admin: cli::AdminRef,
    },
    /// 應用的密鑰（對應 wrangler secret）：put 的值從標準輸入讀
    Secret {
        #[command(subcommand)]
        cmd: SecretCmd,
    },
    /// 列出應用的版本（* 是目前的）
    Versions {
        app: String,
        #[command(flatten)]
        admin: cli::AdminRef,
    },
    /// 回到上一個版本，或用 --to 指定版本（--to path 回到設定檔的 path）
    Rollback {
        app: String,
        #[arg(long)]
        to: Option<String>,
        #[command(flatten)]
        admin: cli::AdminRef,
    },
    /// 重新載入應用（改了 wrangler 設定或密鑰之後）
    Reload {
        app: String,
        #[command(flatten)]
        admin: cli::AdminRef,
    },
    /// 清閘道快取（--prefix 是「主機 + 路徑」的開頭，例如 example.com/blog/）
    Purge {
        app: String,
        #[arg(long)]
        prefix: Option<String>,
        #[command(flatten)]
        admin: cli::AdminRef,
    },
    /// Analytics Engine 的 SQL 查詢（每個 dataset 是一個 view）
    Analytics {
        sql: String,
        #[arg(long, default_value = ".rucloud")]
        state: PathBuf,
    },
    /// 持續複寫（rucloud.toml 的 [replicate]）：看狀態、還原
    Replica {
        #[command(subcommand)]
        cmd: ReplicaCmd,
    },
    /// 備份整個資料夾（D1、KV、R2、Durable Objects、佇列、部署的版本）；執行中也可以
    Backup {
        #[arg(long, default_value = ".rucloud")]
        state: PathBuf,
        #[arg(short, long)]
        out: PathBuf,
        /// 連 log 檔一起備份
        #[arg(long)]
        with_logs: bool,
    },
    /// 從備份還原（請先停掉 rucloud）
    Restore {
        archive: PathBuf,
        #[arg(long, default_value = ".rucloud")]
        state: PathBuf,
        /// 資料夾不是空的也覆蓋
        #[arg(long)]
        force: bool,
    },
    /// 單獨跑 AI Gateway
    AiGateway {
        #[arg(long, default_value_t = 8790)]
        port: u16,
        #[arg(long, default_value = ".rucloud")]
        state: PathBuf,
        /// 預設快取秒數（0 = 只有帶 cf-aig-cache-ttl 才快取）
        #[arg(long, default_value_t = 0)]
        cache_ttl: u64,
        #[arg(long, default_value_t = 2)]
        retries: u32,
    },
}

#[derive(Subcommand)]
enum SecretCmd {
    /// 設定密鑰：echo -n 值 | rucloud secret put 應用 名稱（或執行後輸入）
    Put {
        app: String,
        name: String,
        #[command(flatten)]
        admin: cli::AdminRef,
    },
    /// 列出密鑰的名稱（值不會顯示）
    List {
        app: String,
        #[command(flatten)]
        admin: cli::AdminRef,
    },
    Delete {
        app: String,
        name: String,
        #[command(flatten)]
        admin: cli::AdminRef,
    },
}

#[derive(Subcommand)]
enum ReplicaCmd {
    /// 列出遠端的快照與檔案
    Status {
        #[arg(long, default_value = "rucloud.toml")]
        config: PathBuf,
    },
    /// 從遠端還原到 state 資料夾（請先停掉 rucloud）
    Restore {
        #[arg(long, default_value = "rucloud.toml")]
        config: PathBuf,
        /// 還原到哪個資料夾（預設用設定檔的 state_dir）
        #[arg(long)]
        state: Option<PathBuf>,
        /// 還原到這個時間點之前最新的快照（RFC 3339，例如 2026-11-05T10:00:00Z）
        #[arg(long)]
        at: Option<String>,
        #[arg(long)]
        force: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_env("RUCLOUD_LOG").unwrap_or_else(|_| "info".into()))
        .with_target(false)
        .init();
    match Cli::parse().cmd {
        Cmd::Dev {
            app,
            port,
            bind,
            instances,
            state,
            d1_init,
            no_watch,
            node,
            s3_port,
            no_sandbox,
            memory_mb,
            max_block_ms,
            env,
            d1_migrate,
            admin_port,
            cache_mb,
            tls_cert,
            tls_key,
            tls_port,
        } => {
            let s3 = match s3_port {
                Some(port) => Some(s3::S3Cfg {
                    port,
                    access_key_id: std::env::var("RUCLOUD_S3_ACCESS_KEY_ID").context("--s3-port 需要環境變數 RUCLOUD_S3_ACCESS_KEY_ID")?,
                    secret_access_key: std::env::var("RUCLOUD_S3_SECRET_ACCESS_KEY")
                        .context("--s3-port 需要環境變數 RUCLOUD_S3_SECRET_ACCESS_KEY")?,
                }),
                None => None,
            };
            let mut init = BTreeMap::new();
            for s in d1_init {
                let (b, f) = s.split_once('=').context("--d1-init 的格式是 BINDING=FILE")?;
                init.insert(b.to_string(), PathBuf::from(f));
            }
            let cfg = ServeConfig {
                state_dir: state,
                node,
                bind,
                edge: None,
                ai_gateway: None,
                s3,
                admin: admin_port.map(|port| config::AdminCfg {
                    port,
                    bind: "127.0.0.1".into(),
                    token: None,
                    host: None,
                }),
                shutdown_timeout: 10,
                compression: true,
                replicate: None,
                dynamic: None,
                install: None,
                email: None,
                ai: None,
                isolation: None,
                trusted_proxies: crate::proxy::default_list(),
                domain: None,
                tls: match (tls_cert, tls_key) {
                    (Some(cert), Some(key)) => Some(tls::TlsCfg {
                        port: tls_port,
                        cert: Some(cert),
                        key: Some(key),
                        acme: None,
                        redirect_http: false,
                    }),
                    (None, None) => None,
                    _ => anyhow::bail!("--tls-cert 和 --tls-key 要一起給"),
                },
                natives: vec![],
                idle_timeout_secs: None,
                apps: vec![AppEntry {
                    path: app,
                    name: None,
                    port: Some(port),
                    hosts: vec![],
                    instances,
                    env_file: None,
                    d1_init: init,
                    env,
                    d1_migrate,
                    watch: !no_watch,
                    sandbox: !no_sandbox,
                    allow_read: vec![],
                    allow_write: vec![],
                    memory_mb,
                    max_block_ms: Some(max_block_ms),
                    log_files: true,
                    log_max_mb: None,
                    do_idle_ms: None,
                    idle_timeout_secs: None,
                    installed: false,
                    untrusted: false,
                    isolate: false,
                    allow_connect: Vec::new(),
                    cache_mb,
                }],
            };
            server::run(cfg, true).await
        }
        Cmd::Serve { config } => server::run(config::load_serve_config(&config)?, false).await,
        Cmd::Init {
            dir,
            template,
            name,
            force,
            list,
        } => {
            if list {
                init::list();
                return Ok(());
            }
            init::create(&dir, &template, name.as_deref(), force)
        }
        Cmd::Types { app, env, output } => types::run(&app, env.as_deref(), output.as_deref()),
        Cmd::Check { target, cloudflare } => {
            if !check::run(&target, cloudflare)? {
                std::process::exit(1);
            }
            Ok(())
        }
        Cmd::D1 { cmd } => cli::d1(cmd),
        Cmd::Kv { cmd } => cli::kv(cmd),
        Cmd::Analytics { sql, state } => {
            let a = analytics::Analytics::open(&state.join("analytics.sqlite"))?;
            println!("{}", serde_json::to_string_pretty(&a.query(&sql)?["data"])?);
            Ok(())
        }
        Cmd::Purge { app, prefix, admin } => cli::purge(&app, prefix.as_deref(), &admin).await,
        Cmd::Replica { cmd } => {
            let (config, state, at, force, restore) = match cmd {
                ReplicaCmd::Status { config } => (config, None, None, false, false),
                ReplicaCmd::Restore { config, state, at, force } => (config, state, at, force, true),
            };
            let c = config::load_serve_config(&config)?;
            let r = c
                .replicate
                .clone()
                .with_context(|| format!("{} 沒有 [replicate]", config.display()))?;
            if restore {
                replicate::restore(&r, &state.unwrap_or(c.state_dir), at.as_deref(), force).await
            } else {
                replicate::status(&r).await
            }
        }
        Cmd::Backup { state, out, with_logs } => cli::backup(&state, &out, with_logs),
        Cmd::Restore { archive, state, force } => cli::restore(&archive, &state, force),
        Cmd::Deploy {
            dir,
            app,
            message,
            no_activate,
            admin,
        } => cli::deploy(&dir, app, &message, !no_activate, &admin).await,
        Cmd::Versions { app, admin } => cli::versions(&app, &admin).await,
        Cmd::Delete { app, purge, admin } => cli::delete(&app, purge, &admin).await,
        Cmd::Secret { cmd } => match cmd {
            SecretCmd::Put { app, name, admin } => cli::secret_put(&app, &name, &admin).await,
            SecretCmd::List { app, admin } => cli::secret_list(&app, &admin).await,
            SecretCmd::Delete { app, name, admin } => cli::secret_delete(&app, &name, &admin).await,
        },
        Cmd::Rollback { app, to, admin } => cli::rollback(&app, to.as_deref(), &admin).await,
        Cmd::Reload { app, admin } => cli::reload(&app, &admin).await,
        Cmd::Tail {
            app,
            admin,
            token,
            n,
            kind,
            json,
        } => cli::tail(&admin, &app, token.as_deref(), n, kind.as_deref(), json).await,
        Cmd::R2 { cmd } => cli::r2(cmd),
        Cmd::AiGateway {
            port,
            state,
            cache_ttl,
            retries,
        } => {
            std::fs::create_dir_all(&state)?;
            let gw = ai_gateway::Gateway::new(
                ai_gateway::GatewayCfg {
                    port,
                    cache_ttl,
                    retries,
                    ..Default::default()
                },
                &state,
            )?;
            let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
            tracing::info!("AI Gateway：http://localhost:{port}/<gateway>/<provider>/...");
            axum::serve(listener, ai_gateway::router(gw)).await?;
            Ok(())
        }
    }
}
