use near_and_next_server::{
    api,
    schedule::{Error, Feed, ImportState, Operator},
    service::{AppState, Settings, collectors},
};
use std::{path::PathBuf, sync::Arc};

fn main() -> Result<(), Error> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    match args.as_slice() {
        [] => serve(),
        [flag, op, path, zip] if flag == "--stage" => {
            let operator = Operator::ALL
                .into_iter()
                .find(|o| Some(o.name()) == op.to_str())
                .ok_or("invalid operator")?;
            near_and_next_server::schedule::refresh::build_database(
                path.as_ref(),
                operator,
                std::fs::File::open(zip)?,
                jiff::Timestamp::now(),
            )
        }
        _ => Err("unexpected server arguments".into()),
    }
}
#[tokio::main]
async fn serve() -> Result<(), Error> {
    let _ = dotenvy::from_path("server/.env");
    let _ = dotenvy::from_path(".env");
    let state = AppState::new(Settings::from_env()?)?;
    std::fs::create_dir_all(&state.data_dir)?;
    for op in Operator::ALL {
        state
            .cache
            .write()
            .await
            .imports
            .insert(op, ImportState::Loading);
        for suffix in ["sqlite", "previous.sqlite"] {
            if let Ok(f) = Feed::open(&state.data_dir.join(format!("{}.{suffix}", op.name())), op) {
                state.install(op, Arc::new(f)).await?;
                break;
            }
        }
    }
    let address = match std::env::var("BIND_ADDR") {
        Ok(v) => v,
        Err(_) => match std::env::var("PORT") {
            Ok(v) => format!("0.0.0.0:{}", v.parse::<u16>()?),
            Err(_) => "127.0.0.1:3001".into(),
        },
    };
    let static_dir = std::env::var_os("STATIC_DIR").map(PathBuf::from);
    if let Some(p) = &static_dir
        && (!p.join("index.html").is_file()
            || state
                .data_dir
                .canonicalize()?
                .starts_with(p.canonicalize()?))
    {
        return Err("STATIC_DIR must contain only the built public site".into());
    }
    let listener = tokio::net::TcpListener::bind(address).await?;
    println!("Listening on {}", listener.local_addr()?);
    let mut tasks = collectors(state.clone());
    let (stop, rx) = tokio::sync::oneshot::channel();
    let server = axum::serve(
        listener,
        api::router(state, static_dir)
            .into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = rx.await;
    });
    let mut http = tokio::spawn(async move { server.await });
    let failed = tokio::select! {_=shutdown()=>false,_=tasks.join_next()=>true,result=&mut http=>{result??;return Ok(())}};
    let _ = stop.send(());
    tasks.abort_all();
    tokio::time::timeout(std::time::Duration::from_secs(12), http).await???;
    if failed {
        return Err("A required background task exited".into());
    }
    Ok(())
}
async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
}
