//! Fresh-heap bench: COLD (start+load) vs SNAPSHOT restore. Run:
//! cargo test --release fresh_heap -- --ignored --nocapture
use crate::external::External;
use crate::invocation::Shared;
use crate::modules::{KatsudouLoader, wrapper_specifier};
use crate::node::ported::sys::NodeEnv;
use crate::node::ported::worker::{WorkerConfig, WorkerRequest, WorkerResponse, WorkerState};
use crate::worker::{WorkerLoader, CLOUDFLARE_WORKERS, CLOUDFLARE_WORKERS_SOURCE, read_config};
use deno_core::{JsRuntime, JsRuntimeForSnapshot, PollEventLoopOptions, RuntimeOptions};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::Instant;

const N: usize = 20;

fn exts() -> Vec<deno_core::Extension> {
    let mut e = vec![crate::invocation::extension(), crate::process::extension(), crate::modules::extension(), crate::workflow::extension(), crate::durable::extension()];
    e.extend(crate::node::extensions());
    e
}

fn opts(snapshot: Option<&'static [u8]>) -> RuntimeOptions {
    let wrappers = Rc::new(RefCell::new(HashMap::new()));
    wrappers.borrow_mut().insert(wrapper_specifier(CLOUDFLARE_WORKERS), CLOUDFLARE_WORKERS_SOURCE.to_owned());
    RuntimeOptions { extensions: exts(), module_loader: Some(Rc::new(WorkerLoader { inner: KatsudouLoader { wrappers } })), startup_snapshot: snapshot, ..Default::default() }
}

fn put_state(state: &mut deno_core::OpState, config: WorkerConfig) {
    let shared: Shared = Rc::new(RefCell::new(None));
    state.put(shared);
    state.put(NodeEnv(config.vars.clone()));
    state.put(External::new(None, &[], None));
    let mut w = WorkerState::default();
    w.config = config;
    state.put(w);
    crate::workflow::install(state, None);
}

fn cfg(dir: &std::path::Path) -> (WorkerConfig, PathBuf) {
    let mut vars = HashMap::new();
    vars.insert("PROVIDER_URL".to_string(), "http://127.0.0.1:1".to_string());
    read_config(dir, vars).unwrap()
}

fn entry_code(dir: &std::path::Path, main: &std::path::Path) -> (deno_core::ModuleSpecifier, String) {
    let entry = deno_core::ModuleSpecifier::from_file_path(dir.join("__katsudou_entry.js")).unwrap();
    let target = deno_core::ModuleSpecifier::from_file_path(main).unwrap();
    (entry, format!("import * as ns from {};\nglobalThis.__kNs = ns;\n", serde_json::to_string(target.as_str()).unwrap()))
}

fn rss_mb() -> f64 {
    let out = std::process::Command::new("ps").args(["-o", "rss=", "-p", &std::process::id().to_string()]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).trim().parse::<f64>().unwrap_or(0.0) / 1024.0
}

fn stats(mut v: Vec<f64>) -> (f64, f64) {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    (v[v.len() / 2], v[((v.len() as f64) * 0.95).ceil() as usize - 1])
}

async fn request(rt: &mut JsRuntime, id: u32) -> Result<WorkerResponse, String> {
    let (tx, mut rx) = tokio::sync::oneshot::channel();
    {
        let st = rt.op_state();
        let mut st = st.borrow_mut();
        let w = st.borrow_mut::<WorkerState>();
        w.pending.insert(id, WorkerRequest { method: "GET".into(), url: "http://127.0.0.1:9871/apps/app/api/build".into(), headers: vec![], body: vec![] });
        w.replies.insert(id, tx);
    }
    rt.execute_script("<dispatch>", format!("__kDispatch({id})")).map_err(|e| e.to_string())?;
    let deadline = tokio::time::sleep(std::time::Duration::from_secs(20));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            r = &mut rx => return r.map_err(|e| e.to_string())?,
            r = rt.run_event_loop(PollEventLoopOptions::default()) => { r.map_err(|e| e.to_string())?; tokio::time::sleep(std::time::Duration::from_millis(5)).await; }
            _ = &mut deadline => return Err("timeout".into()),
        }
    }
}

fn heap(rt: &mut JsRuntime) -> (usize, usize) {
    let s = rt.v8_isolate().get_heap_statistics();
    (s.used_heap_size(), s.total_heap_size())
}

#[test]
#[ignore]
fn fresh_heap_bench() {
    let dir = PathBuf::from(std::env::var("BENCH_WORKER_DIR").expect("BENCH_WORKER_DIR")).canonicalize().unwrap();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
        let rss0 = rss_mb();
        // ---- COLD
        let mut cold = vec![];
        let mut cold_resp = None;
        for i in 0..N {
            let (config, main) = cfg(&dir);
            let t = Instant::now();
            let (mut runtime, entry, code) = crate::worker::start(&dir, &main, config, None).unwrap();
            crate::worker::load(&mut runtime, &entry, code).await.unwrap();
            cold.push(t.elapsed().as_secs_f64() * 1000.0);
            if i == 0 {
                let (u, t) = heap(&mut runtime);
                println!("COLD run0 rss_mb={:.1} (baseline before {:.1}) heap_used={:.1}MB heap_total={:.1}MB", rss_mb(), rss0, u as f64 / 1048576.0, t as f64 / 1048576.0);
                let r = request(&mut runtime, 1).await.expect("cold request");
                cold_resp = Some((r.status, String::from_utf8_lossy(&r.body).to_string()));
            }
            if i == N - 1 { println!("COLD last rss_mb={:.1}", rss_mb()); }
            drop(runtime);
        }
        let (m, p) = stats(cold);
        println!("COLD_MS median={m:.1} p95={p:.1}");
        println!("COLD_RESP {:?}", cold_resp);
        // ---- SNAPSHOT
        let (config, main) = cfg(&dir);
        let t = Instant::now();
        let mut snap = JsRuntimeForSnapshot::new(opts(None));
        put_state(&mut snap.op_state().borrow_mut(), config);
        let (entry, code) = entry_code(&dir, &main);
        crate::worker::load(&mut snap, &entry, code).await.expect("snapshot-side load");
        println!("SNAP evaluated in {:.1}ms", t.elapsed().as_secs_f64() * 1000.0);
        let t = Instant::now();
        let data = snap.snapshot();
        println!("SNAP_TAKEN ms={:.1} bytes={}", t.elapsed().as_secs_f64() * 1000.0, data.len());
        let data: &'static [u8] = Box::leak(data);
        let mut restore = vec![];
        let mut resp = None;
        for i in 0..N {
            let (config, _) = cfg(&dir);
            let t = Instant::now();
            let mut runtime = JsRuntime::new(opts(Some(data)));
            put_state(&mut runtime.op_state().borrow_mut(), config);
            restore.push(t.elapsed().as_secs_f64() * 1000.0);
            if i == 0 {
                let (u, t) = heap(&mut runtime);
                println!("RESTORE run0 rss_mb={:.1} heap_used={:.1}MB heap_total={:.1}MB", rss_mb(), u as f64 / 1048576.0, t as f64 / 1048576.0);
                let r = request(&mut runtime, 1).await;
                resp = Some(r.map(|r| (r.status, String::from_utf8_lossy(&r.body).to_string())));
            }
        }
        let (m, p) = stats(restore);
        println!("RESTORE_MS median={m:.1} p95={p:.1}");
        println!("RESTORE_RESP {:?}", resp);
        println!("MATCH {}", resp.as_ref().and_then(|r| r.as_ref().ok()) == cold_resp.as_ref());
        // ---- AFTER: bootstrap-only snapshot, the user module evaluated per heap with the code cache warm
        let mut boot = JsRuntimeForSnapshot::new(crate::worker::options(None));
        crate::worker::put_state(&mut boot.op_state().borrow_mut(), WorkerConfig { vars: Default::default(), assets_dir: None }, None);
        crate::worker::bootstrap(&mut boot).unwrap();
        let bdata: &'static [u8] = Box::leak(boot.snapshot());
        let mut after = vec![];
        let mut aresp = None;
        for i in 0..N {
            let (config, main) = cfg(&dir);
            let (entry, code) = crate::worker::entry(&dir, &main).unwrap();
            let t = Instant::now();
            let mut runtime = JsRuntime::new(crate::worker::options(Some(bdata)));
            crate::worker::put_state(&mut runtime.op_state().borrow_mut(), config, None);
            crate::worker::load_entry(&mut runtime, &entry, code).await.unwrap();
            after.push(t.elapsed().as_secs_f64() * 1000.0);
            if i == 0 {
                let r = request(&mut runtime, 1).await;
                aresp = Some(r.map(|r| (r.status, String::from_utf8_lossy(&r.body).to_string())));
            }
        }
        let (m, p) = stats(after);
        println!("AFTER_MS median={m:.1} p95={p:.1}");
        println!("AFTER_RESP {:?}", aresp);
    });
}
