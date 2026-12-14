mod actor;
mod describe;
mod external;
mod host;
mod http;
mod intent;
mod invocation;
mod isolate;
mod journal;
mod modules;
mod node;
mod store;
mod test_stdio;
mod worker;

use crate::host::Host;
use std::collections::HashMap;
use std::env;
use std::error::Error;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

pub(crate) type AnyError = Box<dyn Error + Send + Sync>;

struct Arguments {
    listen: SocketAddr,
    apps: HashMap<String, String>,
    env: HashMap<String, HashMap<String, String>>,
    data_dir: PathBuf,
    idle: Duration,
    modules: HashMap<String, PathBuf>,
    test_mode: bool,
    /// Serve frames on stdin/stdout and evaluate --entry instead of listening for HTTP.
    test_stdio: bool,
    entry: Option<String>,
    /// The data dir is a temp dir this process made and removes on a normal exit.
    temp_data: bool,
}

fn arguments() -> Result<Arguments, AnyError> {
    let mut data_dir = None;
    let mut test_mode = false;
    let mut test_stdio = false;
    let mut entry = None;
    let mut idle = Duration::from_millis(30_000);
    let mut listen = "127.0.0.1:8787".parse()?;
    let mut apps = HashMap::new();
    let mut env: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut modules: HashMap<String, PathBuf> = HashMap::new();
    let mut args = env::args().skip(1);
    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--listen" => {
                let value = args.next().ok_or("--listen requires an address")?;
                listen = value.parse()?;
            }
            "--data-dir" => {
                data_dir = Some(PathBuf::from(args.next().ok_or("--data-dir requires a directory")?));
            }
            "--test-mode" => test_mode = true,
            "--test-stdio" => {
                test_stdio = true;
                test_mode = true;
            }
            "--entry" => entry = Some(args.next().ok_or("--entry requires a file path")?),
            "--idle-ms" => {
                let value = args.next().ok_or("--idle-ms requires milliseconds")?;
                idle = Duration::from_millis(value.parse()?);
            }
            "--app" => {
                let value = args.next().ok_or("--app requires APP_ID=BUNDLE_PATH")?;
                let (app_id, bundle_path) = value
                    .split_once('=')
                    .ok_or("--app requires APP_ID=BUNDLE_PATH")?;
                apps.insert(app_id.to_owned(), fs::read_to_string(bundle_path)?);
            }
            "--env" => {
                let value = args.next().ok_or("--env requires APP_ID=KEY=VALUE")?;
                let (app_id, assignment) = value.split_once('=').ok_or("--env requires APP_ID=KEY=VALUE")?;
                let (name, text) = assignment.split_once('=').ok_or("--env requires APP_ID=KEY=VALUE")?;
                env.entry(app_id.to_owned()).or_default().insert(name.to_owned(), text.to_owned());
            }
            "--modules" => {
                let value = args.next().ok_or("--modules requires APP_ID=DIR")?;
                let (app_id, dir) = value.split_once('=').ok_or("--modules requires APP_ID=DIR")?;
                modules.insert(app_id.to_owned(), PathBuf::from(dir));
            }
            _ => return Err(format!("unknown argument {argument}").into()),
        }
    }
    if test_stdio && entry.is_none() {
        return Err("--test-stdio requires --entry FILE".into());
    }
    if apps.is_empty() {
        return Err("at least one --app APP_ID=BUNDLE_PATH is required".into());
    }
    let temp_data = data_dir.is_none() && test_mode;
    let data_dir = match data_dir {
        Some(dir) => dir,
        None if temp_data => env::temp_dir().join(format!("days-test-{}", std::process::id())),
        None => return Err("--data-dir DIR is required".into()),
    };
    if let Some(unknown) = env.keys().find(|app_id| !apps.contains_key(*app_id)) {
        return Err(format!("--env names unknown app {unknown}").into());
    }
    if let Some(unknown) = modules.keys().find(|app_id| !apps.contains_key(*app_id)) {
        return Err(format!("--modules names unknown app {unknown}").into());
    }
    Ok(Arguments { listen, apps, env, data_dir, idle, modules, test_mode, test_stdio, entry, temp_data })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), AnyError> {
    let Arguments { listen: address, apps, env, data_dir, idle, modules, test_mode, test_stdio, entry, temp_data } = arguments()?;
    // Claim stdout before anything can print to it.
    let frame_out = if test_stdio { Some(test_stdio::claim_stdout()?) } else { None };
    fs::create_dir_all(&data_dir)?;
    let mut host = Host::new(apps, data_dir.clone(), idle)?;
    host.env = env;
    host.modules = modules;
    host.test_mode = test_mode;
    let host = Arc::new(host);
    host.recover().await?;
    let served = match (frame_out, entry) {
        (Some(frame_out), Some(entry)) => {
            // An entry failure must end the process nonzero with the error and stack on stderr.
            let result = test_stdio::run(host, frame_out, &entry).await;
            if let Err(error) = &result {
                eprintln!("entry failed: {error}");
                if temp_data {
                    let _ = fs::remove_dir_all(&data_dir);
                }
                std::process::exit(1);
            }
            result
        }
        _ => http::serve(address, host).await,
    };
    if temp_data {
        let _ = fs::remove_dir_all(&data_dir);
    }
    served
}
