/// 无界面宿主（`berth-gui --headless`，无显示器设备）：Tauri 运行时换成 MockRuntime——
/// 不建 webview，命令仍经同一套 `on_message` 派发与 ACL（任务 11-02-device-first）。
#[cfg(feature = "tauri-runtime")]
pub(crate) static HEADLESS: std::sync::LazyLock<bool> =
    std::sync::LazyLock::new(|| std::env::args().any(|arg| arg == "--headless"));

// 不依赖图形栈的领域在 `berth-core`，按原路径重导出：`crate::git::…` 等写法不变。
pub use berth_core::{
    app_error, backgrounds, berth_agents, berth_tasks, control, data_watch, devices, git, knowledge,
    logging, model_provider, models, platform, preview_watch, remote, sessions, system_resources,
    terminal, tool, versioned_file_responder, workspace_state,
};
pub mod commands;
#[cfg(feature = "tauri-runtime")]
mod core_bridge;
pub mod db;
pub mod event_bridge;
#[cfg(all(target_os = "linux", feature = "tauri-runtime"))]
mod cef_focus;
#[cfg(feature = "tauri-runtime")]
mod file_clipboard;
#[cfg(feature = "tauri-runtime")]
mod file_drag;
#[cfg(unix)]
pub use berth_core::host_lock;
pub mod update;

#[cfg(feature = "tauri-runtime")]
mod tauri_app {
    use std::sync::atomic::{AtomicBool, Ordering};

    use crate::commands::{
        app_update as app_update_commands,
        notification,
        terminal_tauri as terminal_commands,
        windows,
    };
    use crate::terminal::manager::TerminalManager;
    use crate::{
        db,
        git::credential,
        platform::{paths, process},
    };
    use tauri::Manager;
    use tauri_runtime_cef::{
        AsCefWebviewDispatcher, ConsoleMessageLevel, WebviewCefExt, WebviewWindowBuilderCefExt,
    };

    static APP_QUITTING: AtomicBool = AtomicBool::new(false);

    /// 将 CEF 渲染进程中的错误、警告级控制台消息（含 CSP 拦截、未捕获异常、资源加载失败、
    /// 前端模块 `console.warn` 的降级/放弃记录）写入 `berth.*.log`。正式版 CEF 默认
    /// `log_severity = WARNING`，Chromium 不会把 JS 报错落进 `cef.log`，缺少这层转发时
    /// 白屏/卡启动页、长时间运行后的状态漂移都无从取证。
    fn log_webview_console_message(msg: tauri_runtime_cef::ConsoleMessage) {
        let is_error = matches!(
            msg.level,
            ConsoleMessageLevel::Error | ConsoleMessageLevel::Fatal
        );
        let is_warning = matches!(msg.level, ConsoleMessageLevel::Warning);
        let is_csp_warning = is_warning && msg.message.contains("Content Security Policy");
        if !is_error && !is_warning {
            return;
        }
        const MAX_LEN: usize = 2048;
        let text = if msg.message.len() > MAX_LEN {
            let mut end = MAX_LEN;
            while !msg.message.is_char_boundary(end) {
                end -= 1;
            }
            format!("{}...", &msg.message[..end])
        } else {
            msg.message
        };
        let is_benign_noise = berth_core::logging::is_benign_page_message(&text)
            || msg.source.contains("data-tauri-cef-internal");
        if is_benign_noise {
            tracing::debug!("[webview:main] {} ({}:{})", text, msg.source, msg.line);
        } else if is_error || is_csp_warning {
            tracing::error!("[webview:main] {} ({}:{})", text, msg.source, msg.line);
        } else {
            tracing::warn!("[webview:main] {} ({}:{})", text, msg.source, msg.line);
        }
    }

    /// 主窗口页面直连本机回环端口（对方设备的事件流与终端专线，`src/lib/transport/device.ts`）。
    /// 正式版页面来源 `http://tauri.localhost` 在 Chromium 看来不是本机，访问回环要 loopback-network
    /// 权限；桌面没有提示 UI，被拒后以 BLOCK 存进 profile，之后事件流一直被拦（macOS 实测）。
    /// 每次页面加载给应用自己的来源显式写 ALLOW（覆盖已存的 BLOCK）；dev 的 `localhost` 本就不受限，
    /// 写了也无影响。内置浏览器标签页是别的 webview，不经过这里。
    fn allow_app_loopback<R: tauri::Runtime>(webview: &tauri::WebviewWindow<R>, url: &tauri::Url)
    where
        R::WebviewDispatcher: AsCefWebviewDispatcher,
    {
        if !matches!(url.host_str(), Some("tauri.localhost" | "localhost" | "127.0.0.1")) {
            return;
        }
        let origin = url.origin().ascii_serialization();
        let applied = webview.with_cef_webview(move |view| {
            use cef::{ImplBrowser, ImplBrowserHost, ImplRequestContext};
            let Some(context) = view.browser().host().and_then(|host| host.request_context())
            else {
                return;
            };
            let origin = cef::CefString::from(origin.as_str());
            context.set_content_setting(
                Some(&origin),
                Some(&origin),
                cef::ContentSettingTypes::LOOPBACK_NETWORK,
                cef::ContentSettingValues::ALLOW,
            );
        });
        if let Err(error) = applied {
            tracing::warn!("[webview:main] loopback permission not applied: {error}");
        }
    }

    /// CEF 运行时参数。
    /// - 关闭 Chromium 自带的组件更新、Safe Browsing、安全 DNS、网络时间等后台外联，避免国内网络超时或意外请求；
    /// - Windows 上用户可在设置里关掉硬件加速（`$BERTH_HOME/preferences.json`，重启生效），绕开驱动黑屏。
    fn cef_runtime() -> tauri_runtime_cef::Cef {
        let cef = tauri_runtime_cef::Cef::default()
            // 禁止 Chromium 后台外联（保留应用自身与插件的正常网络请求）。
            .command_line_arg("--disable-background-networking", None::<String>)
            .command_line_arg("--disable-component-update", None::<String>)
            .command_line_arg("--disable-component-extensions-with-background-pages", None::<String>)
            .command_line_arg("--disable-default-apps", None::<String>)
            .command_line_arg("--disable-domain-reliability", None::<String>)
            .command_line_arg("--disable-sync", None::<String>)
            .disable_features([
                "MediaRouter",
                "OptimizationHints",
                "AutofillServerCommunication",
                "NetworkTimeServiceQuerying",
                "Translate",
                "AimEnabled",
                "AimServerEligibilityEnabled",
                "OnDeviceModelService",
            ])
            .profile_preference("safebrowsing.enabled", false)
            .profile_preference("signin.allowed", false)
            .profile_preference("signin.allowed_on_next_startup", false)
            // DoH / 网络时间 / 组件更新属于 Chromium Local State（全局偏好）。
            .global_preference("dns_over_https.mode", "off")
            .global_preference("network_time.network_time_queries_enabled", false)
            .global_preference("component_updates.component_updates_enabled", false);
        // dev 构建的 chrome-sandbox 在 target 目录里、属主不是 root，Ubuntu 又默认限制非特权 user namespace，
        // 两种沙箱都起不来 CEF 会直接 abort；正式版 deb/rpm 把它装成 root 4755，保持上游默认策略。
        #[cfg(all(target_os = "linux", debug_assertions))]
        let cef = cef.sandbox(tauri_runtime_cef::SandboxPolicy::Disabled);
        #[cfg(target_os = "windows")]
        if crate::platform::preferences::load().disable_hardware_acceleration {
            return cef.command_line_arg("--disable-gpu", None::<String>);
        }
        cef
    }

    pub fn run() {
        // 运行时在 DynRuntime 下按启动方式选：无界面宿主用 MockRuntime，桌面用 CEF。
        let builder = if *crate::HEADLESS {
            tauri::Builder::default().runtime(tauri::test::MockRuntimeInitAttrs::default())
        } else {
            tauri::Builder::default().runtime(cef_runtime())
        };
        run_with(builder)
    }

    fn run_with(builder: tauri::Builder) {
        // debug 桌面构建服务 dev 实例（`~/.berth-dev`、berth-dev.db），与正式版并存。
        berth_core::instance::set(if cfg!(debug_assertions) {
            berth_core::instance::BuildInstance::Dev
        } else {
            berth_core::instance::BuildInstance::Release
        });
        // 核心在主线程同步代码里派发后台任务时用 Tauri 的运行时。
        berth_core::rt::set_handle(tauri::async_runtime::handle().inner().clone());
        // Install the logging subscriber first so it captures everything from
        // here on. The file appender's logs dir is resolved from env (no DB
        // needed); hold the guard for the whole process so buffered file lines
        // flush on a graceful exit.
        let _log_guard = crate::logging::init::init_desktop();

        if let Err(err) = fix_path_env::fix() {
            tracing::error!("[PATH] fix_path_env failed: {err}");
        }
        process::ensure_node_in_path();
        process::ensure_user_npm_prefix_in_path();

        // Must be the first plugin: it short-circuits second launches by
        // signalling the running instance and exiting before any other
        // initialization. The callback runs in the *original* process.
        //
        // Skipped in debug builds so a locally-built `cargo run` instance
        // can run alongside an installed release build of codeg during
        // development. Debug desktop builds use an isolated SQLite file, but
        // they still share other `app.berth` data-dir artifacts with release.
        #[cfg(not(debug_assertions))]
        let builder = if *crate::HEADLESS {
            builder
        } else {
            builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
                // 热启动（Windows / Linux）：解析新实例传入的文件或目录路径并入队，再唤起主窗口。
                let cwd_path = (!cwd.is_empty()).then(|| std::path::PathBuf::from(&cwd));
                let targets = berth_core::control::open_targets::resolve_cli_args(
                    args,
                    cwd_path.as_deref(),
                );
                if !targets.is_empty() {
                    let core = app.try_state::<std::sync::Arc<berth_core::Core>>();
                    berth_core::control::open_targets::enqueue_targets(
                        core.as_deref().map(|c| &c.emitter),
                        &targets,
                    );
                }
                windows::show_main_window(app);
            }))
        };

        let builder = builder
            // Persist every window flag EXCEPT decorations. Decorations are a
            // per-platform decision made by `apply_platform_window_style`
            // (undecorated on Windows/Linux so the app draws its own chrome),
            // not a user preference. Restoring a stale `decorated: true` saved
            // by an older build would call `set_decorations(true)` after the
            // window is built and re-add the native title bar on top of the
            // app's own toolbar — the Linux "double title bar".
            .plugin(
                tauri_plugin_window_state::Builder::new()
                    .with_state_flags(
                        tauri_plugin_window_state::StateFlags::all()
                            & !tauri_plugin_window_state::StateFlags::DECORATIONS,
                    )
                    .build(),
            )
            .plugin(tauri_plugin_opener::init())
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init())
            .plugin(tauri_plugin_notification::init());

        // Dev-only: debug bridge for `tauri-browser` JS eval / screenshots /
        // console streaming during performance measurement (Phase A8).
        // Binds to 127.0.0.1 with a random auth token; never enable in release.
        #[cfg(feature = "debug-bridge")]
        let builder = builder.plugin(tauri_plugin_debug_bridge::init());

        let app = builder
            .manage(TerminalManager::new())
            // Source of truth for an in-flight app self-update so the upgrade
            // UI can survive navigation while download progress continues.
            .manage(crate::update::new_update_state_handle())
            // 插件页面的包内资源（docs/plugin-architecture.md §2.4），与主窗口不同源。
            .register_asynchronous_uri_scheme_protocol("berth-plugin", |_ctx, request, responder| {
                crate::core_bridge::page_protocol(request, responder)
            })
            .setup(|app| {
                let setup_started = std::time::Instant::now();
                let app_data_dir = app.path().app_data_dir()?;

                // Unify the data root across every consumer:
                //   * SQLite database (initialised below)
                //   * `paths::berth_uploads_root`
                //   * `AppState.data_dir` and every desktop command
                //     that injects a git credential helper / askpass
                //     into a subprocess (terminal, ACP, folder ops)
                //
                // The contract is "one effective root, end of story."
                // `paths::resolve_effective_data_dir` is the single
                // source of truth; every desktop call site that
                // historically read `app.path().app_data_dir()` and
                // passed it to a credential helper has been migrated
                // to the same helper so a pre-set `BERTH_DATA_DIR` is
                // honored end-to-end.
                //
                // We also write the absolutized value back to the env,
                // even when the operator pre-set it, so:
                //   * subprocesses inherit an absolute path (a relative
                //     `BERTH_DATA_DIR` would otherwise re-resolve
                //     against the subprocess CWD, which may differ
                //     from ours), and
                //   * any future caller that reaches for the env
                //     directly sees the same value the in-process
                //     resolver returns.
                //
                // `set_var` is `unsafe` in edition 2024. We are still
                // single-threaded at this point: `setup` runs on the
                // main thread before any window or async runtime task
                // reads the var, the Tauri plugins registered above
                // (window state, opener, dialog, updater, process,
                // notification) do not read `BERTH_DATA_DIR`, and the
                // value is never mutated again for the lifetime of the
                // process.
                // Operator env hard-cut: CODEG_* alone is no longer accepted.
                if let Err(err) = paths::reject_known_legacy_operator_envs() {
                    tracing::error!("[paths][FATAL] {err}");
                    // Surface to stderr as well for desktop launches without a
                    // log viewer yet.
                    eprintln!("[BERTH][FATAL] {err}");
                    std::process::exit(2);
                }

                let effective_data_dir = paths::resolve_effective_data_dir(&app_data_dir);
                // SAFETY: see the rationale block above — still
                // single-threaded at setup; edition 2024 requires the
                // `unsafe` block around `std::env::set_var`.
                unsafe {
                    std::env::set_var("BERTH_DATA_DIR", &effective_data_dir);
                }

                // 同一数据目录只有一个宿主，GUI 优先（`host_lock`）。
                #[cfg(unix)]
                if *crate::HEADLESS {
                    match crate::host_lock::hold(&effective_data_dir) {
                        // 锁随进程存活。
                        Some(lock) => std::mem::forget(lock),
                        None => std::process::exit(0),
                    }
                } else {
                    crate::host_lock::take_over(&effective_data_dir);
                }

                // 若本机已加入守望节点星型组网，启动入站守护（30s 心跳 + 白名单同步 + IrohNodeListener）。
                tauri::async_runtime::spawn(berth_core::devices::keep_mesh_inbound_running(
                    effective_data_dir.clone(),
                ));

                // 内置专家「Berth 助手」：缺失补上，用户没改过的随版本更新，改过的不动。
                match berth_tool_core::builtin::ensure() {
                    Ok(written) if !written.is_empty() => {
                        tracing::info!("[builtin] wrote {}", written.join(", "))
                    }
                    Ok(_) => {}
                    Err(error) => tracing::warn!("[builtin] cannot write built-in assets: {error}"),
                }

                // HOME 是用户资产（tools/experts/skills），DATA 是应用数据
                // （db/uploads/logs）。两者可以不同：dev 默认 HOME=~/.berth、
                // DATA=~/.berth-dev。uploads/logs 跟随 DATA_DIR。
                if let Some(home) = std::env::var_os("BERTH_HOME").filter(|s| !s.is_empty()) {
                    let home_path = credential::absolutize(std::path::Path::new(&home));
                    if home_path != effective_data_dir {
                        tracing::info!(
                            "[paths] BERTH_HOME ({}) holds user assets; BERTH_DATA_DIR ({}) holds app data.",
                            home_path.display(),
                            effective_data_dir.display()
                        );
                    }
                }

                let app_version = env!("CARGO_PKG_VERSION");
                let database = tauri::async_runtime::block_on(db::init_database(
                    &effective_data_dir,
                    app_version,
                ))
                .map_err(|e| e.to_string())?;
                tracing::info!(
                    "[Startup] database ready +{}ms",
                    setup_started.elapsed().as_millis()
                );
                // 复用宿主实际打开的实例与连接，不从终端 cwd 或 daemon endpoint 猜 owner。
                app.state::<TerminalManager>()
                    .configure_project_database(
                        &berth_project_core::instance::DataInstance::create_if_missing(
                            &effective_data_dir,
                            db::database_file_name(),
                        ),
                        database.conn.clone(),
                        crate::control::resolve_gui_endpoint()
                            .map(berth_term_ipc::LocalEndpoint::into_path)
                            .map_err(|error| error.to_string()),
                    )
                    .map_err(|error| error.to_string())?;
                let core = std::sync::Arc::new(berth_core::Core::new(
                    db::AppDatabase {
                        conn: database.conn.clone(),
                    },
                    effective_data_dir.clone(),
                    crate::event_bridge::tauri(app.handle().clone()),
                    app.state::<TerminalManager>().inner().clone_ref(),
                ));
                berth_core::services::start(&core);
                // control socket 是尽力启动的本机控制面（CLI `berth` → 本宿主），主窗口即桌面主窗口。
                let browser_app = app.handle().clone();
                berth_core::control::register_browser_handler(std::sync::Arc::new(move |params| {
                    let app = browser_app.clone();
                    Box::pin(async move {
                        crate::commands::browser::browser_action_from_value(app, params).await
                    })
                }));
                let main_window = app.handle().clone();
                berth_core::control::spawn(&core, move || {
                    main_window
                        .get_webview_window("main")
                        .map(|window| window.is_visible().unwrap_or(false))
                });
                app.manage(core);
                app.manage(database);
                // 冷启动：解析命令行传入的外部文件/目录路径并登记到 pending 注册表，
                // 等主窗口前端挂载后通过 WorkspaceOpenFileListener 领取打开。
                if !*crate::HEADLESS {
                    let cwd = std::env::current_dir().ok();
                    let targets = berth_core::control::open_targets::resolve_cli_args(
                        std::env::args(),
                        cwd.as_deref(),
                    );
                    if !targets.is_empty() {
                        let core = app.state::<std::sync::Arc<berth_core::Core>>();
                        berth_core::control::open_targets::enqueue_targets(
                            Some(&core.emitter),
                            &targets,
                        );
                    }
                }
                let db = app.state::<db::AppDatabase>();

                // Load saved appearance settings before any window is created.
                tauri::async_runtime::block_on(windows::load_saved_zoom(&db.conn));
                tauri::async_runtime::block_on(windows::load_saved_appearance_mode(&db.conn));

                // System tray: required for the WeChat-style hide-on-close
                // flow on Windows/Linux (no built-in dock to bring the
                // workspace back). Locale comes from the persisted language
                // settings; system mode falls back to English here, which
                // the user can fix by switching to manual mode.
                if !*crate::HEADLESS {
                    let tray_locale = tauri::async_runtime::block_on(
                        crate::commands::system_settings::load_system_language_settings(&db.conn),
                    )
                    .map(|settings| settings.language)
                    .unwrap_or_default();
                    if let Err(err) = windows::install_tray_icon(app.handle(), tray_locale) {
                        tracing::error!("[Tray] failed to install tray icon: {err}");
                    }
                }

                tracing::info!(
                    "[Startup] settings + tray ready +{}ms",
                    setup_started.elapsed().as_millis()
                );

                // Single-window workspace: ensure the main window exists.
                // Workspace state (open folders, opened tabs, active tab) is
                // restored by the frontend via `list_open_folder_details` /
                // `list_opened_tabs` inside the main window.
                tracing::info!(
                    "[Startup] creating main window +{}ms",
                    setup_started.elapsed().as_millis()
                );
                if app.get_webview_window("main").is_none() {
                    let url = tauri::WebviewUrl::App("workspace".into());
                    let builder = tauri::WebviewWindowBuilder::new(app, "main", url)
                        .title("Berth")
                        .inner_size(1260.0, 860.0)
                        .min_inner_size(400.0, 600.0)
                        .on_console_message(log_webview_console_message)
                        .on_page_load(|webview, payload| {
                            if payload.event() == tauri::webview::PageLoadEvent::Started {
                                allow_app_loopback(&webview, payload.url());
                            }
                        });
                    let builder = windows::apply_platform_window_style(builder);
                    // The workspace title bar is taller than the shared default
                    // (it hosts the tab strips), so nudge the native macOS
                    // traffic lights down to stay vertically centred.
                    #[cfg(target_os = "macos")]
                    let builder = builder.traffic_light_position(
                        windows::workspace_window_traffic_light_position(),
                    );
                    if let Ok(w) = builder.build() {
                        windows::post_window_setup(&w);
                    }
                }

                // 远程访问页：放在主窗口创建之后再监听，避免窗口尚未就绪时远程重连立即落入
                // `TauriShell::invoke` 触发瞬态失败或占位页竞态；没填地址或没设密码时不监听。
                tauri::async_runtime::spawn(crate::core_bridge::host_remote(app.handle().clone()));

                Ok(())
            })
            .on_menu_event(|app, event| {
                let id = event.id().as_ref().to_string();

                // Tray menu items act in Rust directly: showing the
                // workspace and quitting are both pure runtime concerns
                // with no UI state to coordinate.
                if id.starts_with(windows::TRAY_MENU_ID_PREFIX) {
                    match id.as_str() {
                        windows::TRAY_MENU_ID_SHOW => windows::show_main_window(app),
                        windows::TRAY_MENU_ID_QUIT => windows::request_quit(app),
                        _ => {}
                    }
                }
            })
            .on_window_event(|window, event| {
                #[cfg(target_os = "linux")]
                if let tauri::WindowEvent::Focused(true) = event {
                    crate::cef_focus::focus_browser(window);
                    crate::cef_focus::raise_overlay_webviews(window);
                }

                let label = window.label().to_string();

                if label == "main" {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        // The close button does one of two things, depending
                        // on whether the platform can keep the workspace
                        // recoverable while it's hidden:
                        //
                        //   * tray usable (macOS, Windows + tray): WeChat-style
                        //     hide. App keeps running, tray brings it back.
                        //   * tray not usable (Linux, tray install failed):
                        //     a real app exit, after the webview confirms
                        //     unsaved edits (`request_quit`). Letting only `main`
                        //     close would orphan auxiliary windows in a
                        //     process with no workspace and no way to bring
                        //     it back.
                        //
                        // ExitRequested itself reaches this branch with
                        // APP_QUITTING already set — that's the only path
                        // that should fall through to the cleanup below.
                        if !APP_QUITTING.load(Ordering::Relaxed) {
                            api.prevent_close();
                            if windows::can_hide_to_tray() {
                                let hidden = window.hide();
                                tracing::info!("[Window] close button hides main window: {hidden:?}");
                                if let Some(core) = window.app_handle().try_state::<std::sync::Arc<berth_core::Core>>() {
                                    core.current_terminal.clear();
                                    core.current_document.clear_workspace();
                                }
                            } else {
                                windows::request_quit(window.app_handle());
                            }
                            return;
                        }
                        let app = window.app_handle();
                        if let Some(tm) = app.try_state::<TerminalManager>() {
                            let released = tm.detach_by_owner_window(&label);
                            tracing::info!(
                                "[TERM] main window closing released_terminal_clients={}",
                                released
                            );
                        }
                    }
                }
            })
            .invoke_handler(crate::core_bridge::invoke_handler(tauri::generate_handler![
                crate::file_clipboard::clipboard_read_files,
                crate::file_clipboard::clipboard_write_files,
                crate::file_drag::start_file_drag,
                windows::update_traffic_light_position,
                windows::update_appearance_mode,
                windows::set_tray_locale,
                app_update_commands::app_update_state,
                app_update_commands::perform_app_update,
                app_update_commands::restart_app,
                crate::core_bridge::device_fetch,
                crate::core_bridge::device_fetch_cancel,
                terminal_commands::terminal_attach_channel,
                notification::send_notification,
                crate::commands::browser::browser_action,
            ]))
            .build(tauri::generate_context!())
            .expect("error while building tauri application");
        // 无界面宿主不进事件循环（MockRuntime 的 `run` 是每秒处理一条消息的测试循环）：
        // 只跑一次 `run_iteration` 执行 setup（MockRuntime 的迭代本身是空操作），之后主线程任务
        // 就地执行，进程靠远程访问与后台任务存活。
        if *crate::HEADLESS {
            let mut app = app;
            #[allow(deprecated)]
            app.run_iteration(|_, _| {});
            tauri::async_runtime::block_on(std::future::pending::<()>());
            return;
        }
        app.run(|app, event| match event {
                tauri::RunEvent::ExitRequested { .. } => {
                    APP_QUITTING.store(true, Ordering::Relaxed);
                    if let Some(tm) = app.try_state::<TerminalManager>() {
                        tm.detach_all();
                    }
                    crate::preview_watch::stop_all_preview_watches();
                }
                tauri::RunEvent::Opened { urls } => {
                    // macOS（Finder 打开方式 / 双击 / 拖到 Dock 图标）：
                    // tauri-runtime-cef 的 NSApplicationDelegate::application:openURLs:
                    // 会通过 RunEvent::Opened 派发 file:// URL 列表。
                    let targets = berth_core::control::open_targets::resolve_url_strings(
                        urls.iter().map(|url| url.as_str()),
                    );
                    if !targets.is_empty() {
                        let core = app.try_state::<std::sync::Arc<berth_core::Core>>();
                        berth_core::control::open_targets::enqueue_targets(
                            core.as_deref().map(|c| &c.emitter),
                            &targets,
                        );
                    }
                    windows::show_main_window(app);
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { has_visible_windows, .. } => {
                    tracing::info!("[Window] dock reopen has_visible_windows={has_visible_windows}");
                    // Dock-icon click: bring the workspace forward
                    // unconditionally. `has_visible_windows` is true
                    // whenever any auxiliary window (commit, merge, stash…)
                    // is alive, so gating on it would suppress recovery
                    // even though `main` itself is hidden.
                    // `show_main_window` is idempotent — already-visible
                    // windows just get re-focused, which is what dock
                    // activation should do anyway.
                    windows::show_main_window(app);
                }
                _ => {}
            });
    }
}

#[cfg(feature = "tauri-runtime")]
pub use tauri_app::run;
